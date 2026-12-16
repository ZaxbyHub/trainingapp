// update-checker.ts — E5 (issue #88): signed application and knowledge-pack
// update channels with rollback.
//
// Design contract (ADR-0010, docs/updates.md):
//   * Offline-first: update checks are OPT-IN. `loadUpdatesState` defaults to
//     `{ optIn: false }` and `runUpdateCheck` performs ZERO network activity
//     until the user explicitly opts in (frozen check C5).
//   * Feed-level trust boundary: everything served over the update feed is
//     Ed25519-signed over the artifact's sha256 (lowercase 64-hex UTF-8
//     message) and verified against the build-time-baked public key. There is
//     no unsigned fallback; a missing/unknown-key/wrong-algorithm/tampered
//     entry is refused (frozen check C3).
//   * The pack install itself rides the existing hardened C8 pipeline
//     (extractPackZip + PackManager.install) through the loopback API, so
//     supersede/rollback semantics (inactive-but-retained) are unchanged
//     (frozen check C4 exercises them against the real PackManager).
//   * Electron-import-free: this module must stay testable under plain node
//     (the desktop vitest electron stub is never needed here).
//
// The pure-diff / verification / opt-in-state surface below is the frozen
// contract the acceptance checks were authored against BEFORE this file
// existed (desktop/src/__tests__/e5-update-checker.test.ts); do not change
// its shape without a sanctioned checkpoint AMEND.
import { createHash, createPublicKey, randomBytes, verify as cryptoVerify } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
  fsyncSync,
  openSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { open as openFile, type FileHandle } from 'node:fs/promises';
import { MAX_PACK_ARCHIVE_BYTES } from './backend/packs/pack-size-limits.js';

const require_ = createRequire(import.meta.url);
const Ajv2020 = require_('ajv/dist/2020') as new (opts?: {
  allErrors?: boolean;
  strict?: boolean;
}) => { compile(schema: object): (data: unknown) => boolean };
const addFormats = require_('ajv-formats') as (ajv: unknown) => unknown;

// ---------------------------------------------------------------------------
// Frozen contract types
// ---------------------------------------------------------------------------

// NOTE: this interface mirrors contracts/pack-feed.schema.json by hand; the
// schema file remains the authoritative validator at runtime. `signature` is
// OPTIONAL here because diff-level code handles pre-verification entries;
// the SCHEMA requires it, so an unsigned entry can never pass validation.
export interface FeedVersionEntry {
  version: string;
  published_at: string;
  sha256: string;
  size_bytes: number;
  download_url: string;
  supersedes?: string[];
  signature?: { algorithm: string; key_id: string; value: string };
}

export interface FeedPackEntry {
  pack_id: string;
  versions: FeedVersionEntry[];
}

export interface PackFeedDocument {
  schema_version: number;
  generated_at?: string;
  packs: FeedPackEntry[];
  app?: {
    versions: Array<{
      version: string;
      published_at: string;
      sha256: string;
      size_bytes: number;
      download_url: string;
      notes_url?: string;
      signature?: { algorithm: string; key_id: string; value: string };
    }>;
  };
}

export interface TrustedKey {
  key_id: string;
  public_key: string; // base64 DER SubjectPublicKeyInfo of an ed25519 key
}

export interface PackUpdateCandidate {
  packId: string;
  currentVersion: string;
  availableVersion: string;
  publishedAt: string;
  downloadUrl: string;
  sha256: string;
  sizeBytes: number;
}

export interface UpdatesState {
  optIn: boolean;
  feedUrl?: string;
  /** Main-owned local feed choice; never returned to the renderer. */
  feedFile?: string;
}

export interface UpdateCheckDeps {
  fetchFeed: (url: string) => Promise<SignedFeedBytes>;
}

export interface SignedFeedBytes {
  feedBytes: Uint8Array;
  signatureBytes: Uint8Array;
}

export type UpdateCheckOutcome =
  | { skipped: true; reason: string }
  | {
      skipped: false;
      candidates: PackUpdateCandidate[];
      refused: Array<{ packId: string; version: string; reason: string }>;
      error?: string;
      /** Winning feed entry per candidate packId — the signed object the
       * apply path re-verifies (candidates themselves carry no signature). */
      entries?: Record<string, FeedVersionEntry>;
      /** The validated feed document, for consumers that diff more than the
       * pack list (the desktop wiring diffs the app section, ADR-0010). */
      feed?: PackFeedDocument;
    };

// ---------------------------------------------------------------------------
// Baked trust anchor + feed location
// ---------------------------------------------------------------------------

/** Build-time-baked feed signing public key (base64 DER SPKI, ed25519).
 * Ceremony and custody: docs/adr/0010-update-channels.md — the private half
 * lives with the release owner OUTSIDE any repository; rotation ships a new
 * baked key plus a new key_id. */
export const UPDATE_FEED_PUBLIC_KEY: TrustedKey = {
  key_id: 'trainingapp-update-feed-2026-09',
  public_key: 'MCowBQYDK2VwAyEADMDkiyQsDNMPSdRlmNxr+dePysmqGTFGyG6EkF9yvXQ=',
};

/** Default feed location: the signed feed document is published as a GitHub
 * Releases asset ("latest" asset URL pattern). An operator can override it
 * via the `feedUrl` field of the profile's updates.json sidecar. */
export const DEFAULT_UPDATE_FEED_URL =
  'https://github.com/ZaxbyHub/trainingapp/releases/latest/download/pack-feed.json';

// ---------------------------------------------------------------------------
// Semver ordering (mirrors pack-manager.ts versionKey/compareVersionKeys)
// ---------------------------------------------------------------------------

interface VersionKey {
  major: number;
  minor: number;
  patch: number;
  pre: number; // 1 = release, 0 = pre-release: releases sort above their own RCs
  preIds: Array<string | number>; // dotted pre-release identifiers (semver 2.0: numeric < alphanumeric, shorter prefix < longer)
}

export function parseVersionKey(version: string): VersionKey | null {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(\+[0-9A-Za-z.-]+)?$/.exec(version.trim());
  if (match === null) return null;
  const preIds: Array<string | number> = [];
  if (match[4] !== undefined) {
    for (const id of match[4].split('.')) {
      preIds.push(/^\d+$/.test(id) ? Number(id) : id);
    }
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] === undefined ? 1 : 0,
    preIds,
  };
}

function comparePreIds(a: Array<string | number>, b: Array<string | number>): number {
  // Identifiers compare left to right; a shorter prefix sorts BELOW a longer one.
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i += 1) {
    const left = a[i];
    const right = b[i];
    if (typeof left === 'number' && typeof right === 'number') {
      if (left !== right) return left - right;
    } else if (typeof left === 'string' && typeof right === 'string') {
      if (left !== right) return left < right ? -1 : 1;
    } else {
      // semver 2.0: numeric identifiers rank below alphanumeric ones
      return typeof left === 'number' ? -1 : 1;
    }
  }
  return a.length - b.length;
}

export function compareVersionKeys(a: VersionKey, b: VersionKey): number {
  for (const field of ['major', 'minor', 'patch', 'pre'] as const) {
    if (a[field] !== b[field]) return a[field] - b[field];
  }
  return comparePreIds(a.preIds, b.preIds);
}

// ---------------------------------------------------------------------------
// Pack update diff (frozen check C2)
// ---------------------------------------------------------------------------

/** The installed version to diff against: the HIGHEST among all rows for the
 * pack (multiple versions are retained after a supersede), so a stale
 * superseded row can never resurrect an already-applied update (review F-004). */
function currentInstalledVersion(
  installed: ReadonlyArray<{ packId: string; version: string }>,
  packId: string,
): string | null {
  let bestKey: ReturnType<typeof parseVersionKey> = null;
  let bestVersion: string | null = null;
  for (const record of installed) {
    if (record.packId !== packId) continue;
    const key = parseVersionKey(record.version);
    if (key === null) continue;
    if (bestKey === null || compareVersionKeys(key, bestKey) > 0) {
      bestKey = key;
      bestVersion = record.version;
    }
  }
  return bestVersion;
}

/** Feed packs merged by pack_id: a duplicate pack_id entry (the schema does
 * not enforce uniqueness, review F-007) contributes its versions to ONE
 * diff instead of emitting competing candidates. */
function mergeFeedPacks(feed: PackFeedDocument): FeedPackEntry[] {
  const byId = new Map<string, FeedPackEntry>();
  for (const feedPack of feed.packs) {
    const existing = byId.get(feedPack.pack_id);
    if (existing === undefined) {
      byId.set(feedPack.pack_id, { pack_id: feedPack.pack_id, versions: [...feedPack.versions] });
    } else {
      existing.versions.push(...feedPack.versions);
    }
  }
  return [...byId.values()];
}

export function checkPackUpdates(
  installed: ReadonlyArray<{ packId: string; version: string }>,
  feed: PackFeedDocument,
): PackUpdateCandidate[] {
  const candidates: PackUpdateCandidate[] = [];
  for (const feedPack of mergeFeedPacks(feed)) {
    const currentVersion = currentInstalledVersion(installed, feedPack.pack_id);
    if (currentVersion === null) continue;
    const best = bestVersionEntry(feedPack.versions, currentVersion);
    if (best !== null) {
      candidates.push(toCandidate(feedPack.pack_id, currentVersion, best));
    }
  }
  return candidates;
}

// ---------------------------------------------------------------------------
// Signature verification (frozen check C3) — Ed25519 over the artifact digest
// ---------------------------------------------------------------------------

export interface VerificationResult {
  ok: boolean;
  detail?: string;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export function verifyFeedEntrySignature(
  entry: FeedVersionEntry,
  trustedKeys: ReadonlyArray<TrustedKey>,
): VerificationResult {
  const signature = entry.signature;
  if (
    signature === undefined ||
    signature === null ||
    typeof signature !== 'object' ||
    typeof signature.algorithm !== 'string' ||
    typeof signature.key_id !== 'string' ||
    typeof signature.value !== 'string'
  ) {
    return { ok: false, detail: 'feed entry carries no signature block; the update feed has no unsigned fallback' };
  }
  if (signature.algorithm !== 'ed25519') {
    return { ok: false, detail: `unsupported signature algorithm '${signature.algorithm}'; only ed25519 is trusted` };
  }
  const trusted = trustedKeys.find((key) => key.key_id === signature.key_id);
  if (trusted === undefined) {
    return { ok: false, detail: `signature key_id '${signature.key_id}' is not in the trusted set` };
  }
  if (signature.value.length !== 88 || !/^[A-Za-z0-9+/]{86}==$/.test(signature.value)) {
    return { ok: false, detail: 'signature value is not valid base64' };
  }
  let signatureBytes: Buffer;
  try {
    signatureBytes = Buffer.from(signature.value, 'base64');
  } catch {
    return { ok: false, detail: 'signature value is not valid base64' };
  }
  let publicKey: ReturnType<typeof createPublicKey>;
  try {
    publicKey = createPublicKey({
      key: Buffer.from(trusted.public_key, 'base64'),
      format: 'der',
      type: 'spki',
    });
  } catch {
    return { ok: false, detail: `trusted key '${trusted.key_id}' is not parseable as DER SPKI` };
  }
  if (publicKey.asymmetricKeyType !== 'ed25519') {
    return { ok: false, detail: `trusted key '${trusted.key_id}' is not an ed25519 key` };
  }
  // The signed message is the artifact digest exactly as published: the
  // lowercase 64-hex sha256 string as UTF-8 bytes.
  const message = Buffer.from(entry.sha256.toLowerCase(), 'utf8');
  const verified = cryptoVerify(null, message, publicKey, signatureBytes);
  if (!verified) {
    return { ok: false, detail: `ed25519 signature verification failed for '${signature.key_id}' over the entry digest` };
  }
  return { ok: true };
}

export function verifyArtifactBytes(
  artifact: Uint8Array,
  entry: FeedVersionEntry,
  trustedKeys: ReadonlyArray<TrustedKey>,
): VerificationResult {
  const actual = createHash('sha256').update(artifact).digest('hex');
  const declared = entry.sha256.toLowerCase();
  if (!SHA256_HEX_RE.test(declared) || actual !== declared) {
    return {
      ok: false,
      detail: `sha256 digest mismatch: downloaded artifact digest ${actual} does not match the feed entry digest ${entry.sha256}`,
    };
  }
  return verifyFeedEntrySignature(entry, trustedKeys);
}

/** Verify the detached signature over the raw feed payload before decoding it. */
export function verifyPackFeedSignature(
  feedBytes: Uint8Array,
  signatureBytes: Uint8Array,
  trustedKeys: ReadonlyArray<TrustedKey>,
): VerificationResult {
  if (!(feedBytes instanceof Uint8Array) || feedBytes.byteLength > FEED_MAX_BYTES) {
    return { ok: false, detail: `feed exceeds the ${FEED_MAX_BYTES}-byte cap` };
  }
  if (!(signatureBytes instanceof Uint8Array) || signatureBytes.byteLength > FEED_SIGNATURE_MAX_BYTES) {
    return { ok: false, detail: `signature exceeds the ${FEED_SIGNATURE_MAX_BYTES}-byte cap` };
  }
  let companionText: string;
  try {
    companionText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(signatureBytes);
  } catch {
    return { ok: false, detail: 'signature companion is not valid UTF-8' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(companionText);
  } catch {
    return { ok: false, detail: 'signature companion is not valid JSON' };
  }
  if (
    typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) ||
    Object.keys(parsed).length !== 3 ||
    !Object.prototype.hasOwnProperty.call(parsed, 'algorithm') ||
    !Object.prototype.hasOwnProperty.call(parsed, 'key_id') ||
    !Object.prototype.hasOwnProperty.call(parsed, 'value')
  ) {
    return { ok: false, detail: 'signature companion must contain exactly algorithm, key_id, and value' };
  }
  const record = parsed as { algorithm: unknown; key_id: unknown; value: unknown };
  if (record.algorithm !== 'ed25519') {
    return { ok: false, detail: 'signature companion algorithm must be ed25519' };
  }
  if (typeof record.key_id !== 'string' || record.key_id.length < 1 || [...record.key_id].length > 200) {
    return { ok: false, detail: 'signature companion key_id is invalid' };
  }
  if (typeof record.value !== 'string' || !/^(?:[A-Za-z0-9+/]{4}){21}[A-Za-z0-9+/][AEIMQUYcgkosw048]==$/.test(record.value)) {
    return { ok: false, detail: 'signature companion value is not canonical 64-byte padded base64' };
  }
  const seenKeyIds = new Set<string>();
  for (const key of trustedKeys) {
    if (seenKeyIds.has(key.key_id)) {
      return { ok: false, detail: `trusted key_id '${key.key_id}' is ambiguous` };
    }
    seenKeyIds.add(key.key_id);
  }
  const matchingKeys = trustedKeys.filter((key) => key.key_id === record.key_id);
  if (matchingKeys.length !== 1) {
    return { ok: false, detail: `signature key_id '${record.key_id}' is not uniquely present in the trusted set` };
  }
  const signature = Buffer.from(record.value, 'base64');
  if (signature.byteLength !== 64 || signature.toString('base64') !== record.value) {
    return { ok: false, detail: 'signature companion value is not canonical 64-byte padded base64' };
  }
  let key: ReturnType<typeof createPublicKey>;
  try {
    key = createPublicKey({ key: Buffer.from(matchingKeys[0]!.public_key, 'base64'), format: 'der', type: 'spki' });
  } catch {
    return { ok: false, detail: `trusted key '${record.key_id}' is not parseable as DER SPKI` };
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    return { ok: false, detail: `trusted key '${record.key_id}' is not an ed25519 key` };
  }
  const message = Buffer.concat([FEED_SIGNATURE_PREFIX, Buffer.from(feedBytes)]);
  if (!cryptoVerify(null, message, key, signature)) {
    return { ok: false, detail: `ed25519 signature verification failed for '${record.key_id}' over the complete pack feed` };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Opt-in state sidecar (frozen check C5) — atomic tmp+rename, fail closed
// ---------------------------------------------------------------------------

const UPDATES_FILE_NAME = 'updates.json';

export function updatesStatePathFor(profileDir: string): string {
  return path.join(profileDir, UPDATES_FILE_NAME);
}

export function loadUpdatesState(profileDir: string): UpdatesState {
  const file = updatesStatePathFor(profileDir);
  if (!existsSync(file)) return { optIn: false };
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { optIn: false };
    }
    const record = parsed as { optIn?: unknown; feedUrl?: unknown; feedFile?: unknown; localFeedOptIn?: unknown };
    if (typeof record.optIn !== 'boolean') return { optIn: false };
    if (
      typeof record.feedFile === 'string' &&
      path.isAbsolute(record.feedFile) &&
      path.basename(record.feedFile).toLowerCase() === 'pack-feed.json'
    ) {
      const localOptIn = record.localFeedOptIn === undefined ? record.optIn : record.localFeedOptIn === true;
      return { optIn: localOptIn, feedFile: record.feedFile };
    }
    // Exact-shape contract: the feedUrl key exists only when a usable string
    // is stored, so a default state reads back as exactly `{ optIn: false }`.
    if (typeof record.feedUrl === 'string' && record.feedUrl !== '') {
      return { optIn: record.optIn, feedUrl: record.feedUrl };
    }
    return { optIn: record.optIn };
  } catch {
    return { optIn: false };
  }
}

export function saveUpdatesState(profileDir: string, state: UpdatesState): void {
  mkdirSync(profileDir, { recursive: true });
  const file = updatesStatePathFor(profileDir);
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  let fd: number | null = null;
  try {
    fd = openSync(tmp, 'w');
    // Older binaries only understand the legacy HTTPS opt-in key. A local
    // feed choice must leave their implicit network updates disabled.
    const persisted = state.feedFile === undefined
      ? state
      : { optIn: false, feedFile: state.feedFile, localFeedOptIn: state.optIn };
    writeSync(fd, JSON.stringify(persisted, null, 2));
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmp, file);
  } catch (err) {
    try {
      if (fd !== null) closeSync(fd);
    } catch {
      /* already closed */
    }
    try {
      unlinkSync(tmp);
    } catch {
      /* nothing to clean */
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// The gated entry point (frozen check C5)
// ---------------------------------------------------------------------------

export async function runUpdateCheck(
  state: UpdatesState,
  installed: ReadonlyArray<{ packId: string; version: string }>,
  deps: UpdateCheckDeps,
  trustedKeys: ReadonlyArray<TrustedKey>,
): Promise<UpdateCheckOutcome> {
  if (!state.optIn) {
    // The gate precedes everything: not even the URL is read, no fetch call
    // is made, nothing leaves the machine.
    return { skipped: true, reason: 'opt-in' };
  }
  const url = state.feedUrl !== undefined && state.feedUrl !== '' ? state.feedUrl : DEFAULT_UPDATE_FEED_URL;
  let signedFeed: SignedFeedBytes;
  try {
    signedFeed = await deps.fetchFeed(url);
  } catch (err) {
    return {
      skipped: false,
      candidates: [],
      refused: [],
      error: `feed fetch failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const feedSignature = verifyPackFeedSignature(signedFeed.feedBytes, signedFeed.signatureBytes, trustedKeys);
  if (!feedSignature.ok) {
    return {
      skipped: false,
      candidates: [],
      refused: [],
      error: `feed signature verification failed: ${feedSignature.detail ?? 'signature is not trusted'}`,
    };
  }
  let feed: PackFeedDocument;
  try {
    const feedText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(signedFeed.feedBytes);
    const parsed: unknown = JSON.parse(feedText);
    // Forward-compat gate (review F-010): a feed the app does not understand
    // must say WHY, so a stranded client knows to update the app.
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'schema_version' in parsed &&
      typeof (parsed as { schema_version: unknown }).schema_version === 'number' &&
      (parsed as { schema_version: number }).schema_version > 1
    ) {
      return {
        skipped: false,
        candidates: [],
        refused: [],
        error: `feed schema version ${(parsed as { schema_version: number }).schema_version} is newer than this app supports (1); update the app to read this feed`,
      };
    }
    const validation = validateFeedDocument(parsed);
    if (!validation.ok) {
      return { skipped: false, candidates: [], refused: [], error: validation.detail };
    }
    feed = parsed as PackFeedDocument;
  } catch (err) {
    return {
      skipped: false,
      candidates: [],
      refused: [],
      error: `feed document is not a valid pack-feed document: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const candidates: PackUpdateCandidate[] = [];
  const refused: Array<{ packId: string; version: string; reason: string }> = [];
  const entries: Record<string, FeedVersionEntry> = {};
  for (const feedPack of mergeFeedPacks(feed)) {
    const currentVersion = currentInstalledVersion(installed, feedPack.pack_id);
    if (currentVersion === null) continue;
    const best = bestVersionEntry(feedPack.versions, currentVersion);
    if (best === null) continue;
    const verdict = verifyFeedEntrySignature(best, trustedKeys);
    if (!verdict.ok) {
      refused.push({ packId: feedPack.pack_id, version: best.version, reason: verdict.detail ?? 'signature verification failed' });
      continue;
    }
    candidates.push(toCandidate(feedPack.pack_id, currentVersion, best));
    entries[feedPack.pack_id] = best;
  }
  return { skipped: false, candidates, refused, entries, feed };
}

/** The newest feed version that compares GREATER than `currentVersion` under
 * the pack semver ordering — the single selection rule shared by
 * `checkPackUpdates` (frozen C2) and `runUpdateCheck` so the production diff
 * and the tested diff cannot drift apart (review round 1, finding 3). */
function bestVersionEntry(
  versions: ReadonlyArray<FeedVersionEntry>,
  currentVersion: string,
): FeedVersionEntry | null {
  const currentKey = parseVersionKey(currentVersion);
  if (currentKey === null) return null;
  let best: FeedVersionEntry | null = null;
  let bestKey: ReturnType<typeof parseVersionKey> = null;
  for (const entry of versions) {
    const entryKey = parseVersionKey(entry.version);
    if (entryKey === null) continue;
    if (compareVersionKeys(entryKey, currentKey) <= 0) continue;
    if (bestKey === null || compareVersionKeys(entryKey, bestKey) > 0) {
      best = entry;
      bestKey = entryKey;
    }
  }
  return best;
}

function toCandidate(packId: string, currentVersion: string, best: FeedVersionEntry): PackUpdateCandidate {
  return {
    packId,
    currentVersion,
    availableVersion: best.version,
    publishedAt: best.published_at,
    downloadUrl: best.download_url,
    sha256: best.sha256,
    sizeBytes: best.size_bytes,
  };
}

// ---------------------------------------------------------------------------
// App-binary update diff (detect + notify only; ADR-0010's manual channel)
// ---------------------------------------------------------------------------

export interface AppUpdateCandidate {
  currentVersion: string;
  availableVersion: string;
  publishedAt: string;
  downloadUrl: string;
  sha256: string;
  sizeBytes: number;
  notesUrl?: string;
}

/** App-update notice derivation, MANDATORY-VERIFY (review round 1, finding 1):
 * the newest app version is selected with the same ordering rule as packs and
 * is returned ONLY when its Ed25519 signature verifies against the trusted
 * keys — an unsigned/untrusted app entry yields null, so an unverifiable
 * download link is never surfaced in Settings. */
export function checkAppUpdateVerified(
  feed: PackFeedDocument,
  currentAppVersion: string,
  trustedKeys: ReadonlyArray<TrustedKey>,
): AppUpdateCandidate | null {
  const versions = feed.app?.versions;
  if (!Array.isArray(versions)) return null;
  const best = bestVersionEntry(versions as FeedVersionEntry[], currentAppVersion);
  if (best === null) return null;
  const verdict = verifyFeedEntrySignature(best, trustedKeys);
  if (!verdict.ok) return null;
  return {
    currentVersion: currentAppVersion,
    availableVersion: best.version,
    publishedAt: best.published_at,
    downloadUrl: best.download_url,
    sha256: best.sha256,
    sizeBytes: best.size_bytes,
    ...((best as { notes_url?: string }).notes_url !== undefined
      ? { notesUrl: (best as { notes_url?: string }).notes_url }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Production glue: hardened fetch, feed validation, apply composition
// ---------------------------------------------------------------------------

const FEED_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB cap on the feed document (plan D8)
const FEED_TIMEOUT_MS = 15_000;

function isHttpsUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '';
  } catch {
    return false;
  }
}

/** Streaming bounded body read (review round 1, finding 2): rejects on the
 * declared content-length BEFORE reading, then accumulates chunks until the
 * cap is exceeded — the connection is cancelled, never buffered past the
 * cap. `capBytes` is an upper bound for the feed (5 MiB) and an exact-size
 * gate for artifacts (callers compare the result length separately). */
async function readBodyCapped(response: Response, capBytes: number): Promise<Uint8Array> {
  const declaredLength = response.headers.get('content-length');
  if (declaredLength !== null && Number(declaredLength) > capBytes) {
    throw new Error(`response body exceeds the ${capBytes}-byte cap (content-length ${declaredLength})`);
  }
  const reader = response.body?.getReader();
  if (reader === undefined) {
    const buffered = new Uint8Array(await response.arrayBuffer());
    if (buffered.byteLength > capBytes) {
      throw new Error(`response body exceeds the ${capBytes}-byte cap`);
    }
    return buffered;
  }
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value === undefined) continue;
    received += value.byteLength;
    if (received > capBytes) {
      void reader.cancel();
      throw new Error(`response body exceeds the ${capBytes}-byte cap`);
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

const MAX_REDIRECT_HOPS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ARTIFACT_IO_HIGH_WATER_MARK = 16 * 1024;

interface HttpsFetchInit {
  timeoutMs: number;
  headers?: Record<string, string>;
}

/** Hardened GET with per-hop validation (review F-013): every redirect target
 * is re-validated as https BEFORE it is requested (redirect:'follow' requests
 * the next hop before any check could run, so an intermediate hop to a LAN or
 * plain-http address was reachable). Credentials are omitted on every hop and
 * no identifying payload is sent. */
async function fetchHttpsOnly(url: string, init: HttpsFetchInit): Promise<Response> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    if (!isHttpsUrl(current)) {
      throw new Error(`refusing to request a non-https URL: ${current}`);
    }
    const response = await fetch(current, {
      method: 'GET',
      credentials: 'omit',
      redirect: 'manual',
      signal: AbortSignal.timeout(init.timeoutMs),
      headers: init.headers,
    });
    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get('location');
      if (location === null) {
        throw new Error(`redirect response ${response.status} without a Location header`);
      }
      void response.body?.cancel();
      current = new URL(location, current).toString();
      continue;
    }
    return response;
  }
  throw new Error(`more than ${MAX_REDIRECT_HOPS} redirects`);
}

/** Node's IncomingMessage keeps artifact bytes on the native stream path. */
async function fetchHttpsArtifactStream(url: string, signal: AbortSignal): Promise<IncomingMessage> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    if (!isHttpsUrl(current)) throw new Error('refusing to request a non-https artifact URL');
    let response: IncomingMessage;
    try {
      response = await new Promise<IncomingMessage>((resolve, reject) => {
        const options = { signal, highWaterMark: ARTIFACT_IO_HIGH_WATER_MARK };
        const request = https.get(current, options, resolve);
        request.once('error', reject);
      });
    } catch {
      if (signal.aborted) throw new Error('artifact download timed out');
      throw new Error('artifact download request failed');
    }
    if (response.statusCode !== undefined && REDIRECT_STATUSES.has(response.statusCode)) {
      const location = response.headers.location;
      response.destroy();
      if (location === undefined) throw new Error(`redirect response ${response.statusCode} without a Location header`);
      try {
        current = new URL(location, current).toString();
      } catch {
        throw new Error('artifact redirect target is invalid');
      }
      continue;
    }
    return response;
  }
  throw new Error(`more than ${MAX_REDIRECT_HOPS} redirects`);
}

/** Hardened production fetchFeed (plan D8): https-only on every hop, credentials omitted,
 * explicit timeout, response capped at 5 MiB. No identifying payload: a bare GET for the feed. */
export async function fetchFeedText(url: string): Promise<string> {
  const bytes = await fetchFeedBytes(url, FEED_MAX_BYTES, { accept: 'application/json' });
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

async function fetchFeedBytes(
  url: string,
  capBytes: number,
  headers: Record<string, string>,
): Promise<Uint8Array> {
  const response = await fetchHttpsOnly(url, { timeoutMs: FEED_TIMEOUT_MS, headers });
  if (!response.ok) {
    throw new Error(`feed fetch answered HTTP ${response.status}`);
  }
  return readBodyCapped(response, capBytes);
}

/** Derive the detached companion from the configured URL before redirects. */
export function signatureUrlForFeed(url: string): string {
  if (!isHttpsUrl(url)) throw new Error('update feed URL must be https');
  const configured = new URL(url);
  configured.pathname = `${configured.pathname}.sig`;
  configured.hash = '';
  return configured.toString();
}

/** Fetch the feed and detached companion under the same hardened HTTPS policy. */
export async function fetchSignedFeed(url: string): Promise<SignedFeedBytes> {
  const signatureUrl = signatureUrlForFeed(url);
  const [feedBytes, signatureBytes] = await Promise.all([
    fetchFeedBytes(url, FEED_MAX_BYTES, { accept: 'application/json' }),
    fetchFeedBytes(signatureUrl, FEED_SIGNATURE_MAX_BYTES, { accept: 'application/json' }),
  ]);
  return { feedBytes, signatureBytes };
}

/** Read a native-picker-selected feed without exposing its path to renderers. */
export function readPackFeedFile(filePath: string): string {
  const absolute = path.resolve(filePath);
  if (path.basename(absolute).toLowerCase() !== 'pack-feed.json') {
    throw new Error('selected file must be named pack-feed.json');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(
      readRegularFileCapped(absolute, FEED_MAX_BYTES, 'feed'),
    );
  } catch (error) {
    if (error instanceof Error && /^(selected file|selected feed|feed document)/.test(error.message)) throw error;
    throw new Error('could not read the selected pack-feed.json');
  }
}

/** Read the selected feed and its sibling signature under identical file checks. */
export function readPackFeedFiles(filePath: string): SignedFeedBytes {
  const absoluteFeed = path.resolve(filePath);
  if (path.basename(absoluteFeed).toLowerCase() !== 'pack-feed.json') {
    throw new Error('selected file must be named pack-feed.json');
  }
  return {
    feedBytes: readRegularFileCapped(absoluteFeed, FEED_MAX_BYTES, 'feed'),
    signatureBytes: readRegularFileCapped(`${absoluteFeed}.sig`, FEED_SIGNATURE_MAX_BYTES, 'signature'),
  };
}

function readRegularFileCapped(filePath: string, capBytes: number, label: 'feed' | 'signature'): Uint8Array {
  let fd: number | null = null;
  try {
    const info = lstatSync(filePath);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error(label === 'feed' ? 'selected feed must be a regular file' : 'selected signature must be a regular file');
    }
    fd = openSync(filePath, 'r');
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > capBytes) {
      throw new Error(label === 'feed'
        ? `feed document exceeds the ${capBytes} byte cap or is not a regular file`
        : `selected signature exceeds the ${capBytes}-byte cap or is not a regular file`);
    }
    const bytes = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) throw new Error(`selected ${label} changed while it was being read`);
      offset += count;
    }
    const extra = Buffer.alloc(1);
    if (readSync(fd, extra, 0, 1, opened.size) !== 0) {
      throw new Error(label === 'feed'
        ? `feed document exceeds the ${capBytes} byte cap`
        : `selected signature exceeds the ${capBytes}-byte cap`);
    }
    return bytes;
  } catch (error) {
    if (error instanceof Error && /^(selected feed|selected signature|feed document)/.test(error.message)) throw error;
    throw new Error(label === 'feed'
      ? 'could not read the selected pack-feed.json'
      : 'could not read the selected pack-feed.json signature');
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

const FEED_SCHEMA_RELATIVE_PATH = 'contracts/pack-feed.schema.json';
export const FEED_SIGNATURE_MAX_BYTES = 4096;
const FEED_SIGNATURE_PREFIX = Buffer.from('TrainingApp pack feed v1\n', 'ascii');

function repoRootFrom(moduleDir: string): string {
  // Marker = contracts/store.schema.sql (review F-002): one of the contract
  // files STAGED into desktop/dist/contracts (and therefore into the packaged
  // asar), like sqlite-store.ts's findRepoRoot. api.openapi.yaml is dev-only
  // and made this walk fail in every packaged install.
  let current = moduleDir;
  for (let depth = 0; depth < 32; depth += 1) {
    if (existsSync(path.join(current, 'contracts', 'store.schema.sql'))) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error('could not locate the repo root (contracts marker not found)');
}

let feedValidator: ((data: unknown) => boolean) | null = null;

/** Validate a parsed feed document against the shipped JSON Schema
 * (contracts/pack-feed.schema.json) — the schema file is the single source
 * of truth, compiled with the same options pack-manager uses. */
export function validateFeedDocument(parsed: unknown): { ok: boolean; detail?: string } {
  if (feedValidator === null) {
    const moduleDir = path.dirname(fileURLToPath(import.meta.url));
    const schemaPath = path.join(repoRootFrom(moduleDir), FEED_SCHEMA_RELATIVE_PATH);
    const schemaJson: unknown = JSON.parse(readFileSync(schemaPath, 'utf8'));
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    // Register the format pack (review F-019): without it the schema's
    // date-time formats validate as plain strings, silently weaker than the
    // pack-manager ajv setup this mirrors.
    addFormats(ajv);
    feedValidator = ajv.compile(schemaJson as object);
  }
  if (!feedValidator(parsed)) {
    return { ok: false, detail: 'feed document does not satisfy contracts/pack-feed.schema.json' };
  }
  return { ok: true };
}

/** Validate every URL and Ed25519 signature before a local feed is selected. */
export function validateSignedFeedDocument(
  parsed: unknown,
  trustedKeys: ReadonlyArray<TrustedKey>,
): VerificationResult {
  const schema = validateFeedDocument(parsed);
  if (!schema.ok) return { ok: false, detail: schema.detail };
  const feed = parsed as PackFeedDocument;
  const entries = [
    ...feed.packs.flatMap((pack) => pack.versions),
    ...(feed.app?.versions ?? []),
  ];
  for (const entry of entries) {
    if (!isHttpsUrl(entry.download_url)) {
      return { ok: false, detail: `artifact URL for version ${entry.version} must use HTTPS without credentials` };
    }
    const signature = verifyFeedEntrySignature(entry, trustedKeys);
    if (!signature.ok) {
      return { ok: false, detail: `version ${entry.version}: ${signature.detail ?? 'signature verification failed'}` };
    }
  }
  return { ok: true };
}

export interface ApplyUpdateDeps {
  downloadArtifact?: (url: string, expectedBytes: number) => Promise<Uint8Array>;
  /** #278: widened to return the INSTALLED identity (packId + version) so
   * applyPackUpdate can verify the artifact that landed is the one asked
   * for, not merely report whatever version came back. */
  installPack?: (zipBytes: Uint8Array, filename: string) => Promise<{ packId: string; version: string }>;
  downloadArtifactFile?: (url: string, expectedBytes: number, destination: string) => Promise<void>;
  installZipFile?: (
    archivePath: string,
    filename: string,
    archiveHandle?: FileHandle,
    expectedBytes?: number,
  ) => Promise<{ packId: string; version: string }>;
}

export interface ApplyUpdateResult {
  applied: boolean;
  version?: string;
  reason?: string;
}

const ARTIFACT_TIMEOUT_MS = 120_000;
const ARTIFACT_FILE_HANDSHAKE_ALLOWANCE_MS = 30_000;
const ARTIFACT_FILE_MINIMUM_BYTES_PER_SECOND = 125_000; // 1 Mbit/s
const PACK_FILE_INSTALL_WORKER_TIMEOUT_MS = 120_000; // DEFAULT_PACK_TIMEOUT_MS in packs/pack-worker.ts
const PACK_FILE_INSTALL_FINALIZATION_ALLOWANCE_MS = 30_000;
const PACK_FILE_INSTALL_MINIMUM_BYTES_PER_SECOND = 8 * 1024 * 1024; // local loopback upload
export const ARTIFACT_FILE_IDLE_TIMEOUT_MS = 60_000;

/** Legacy byte APIs retain their 50 MiB allocation ceiling. */
export const MAX_PACK_ARTIFACT_BYTES = 50 * 1024 * 1024;
/** File-backed production transport shares the pack archive ceiling. */
export const MAX_PACK_ARTIFACT_FILE_BYTES = MAX_PACK_ARCHIVE_BYTES;

/** Keep large signed downloads viable at 1 Mbit/s while retaining the old
 * two-minute floor for small files and a separate connection handshake budget. */
export function getArtifactFileHardTimeoutMs(expectedBytes: number): number {
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0 || expectedBytes > MAX_PACK_ARTIFACT_FILE_BYTES) {
    throw new Error(`feed-declared artifact size exceeds the ${MAX_PACK_ARTIFACT_FILE_BYTES} byte cap`);
  }
  const transferBudgetMs = Math.ceil(expectedBytes / ARTIFACT_FILE_MINIMUM_BYTES_PER_SECOND * 1000);
  return Math.max(ARTIFACT_TIMEOUT_MS, transferBudgetMs + ARTIFACT_FILE_HANDSHAKE_ALLOWANCE_MS);
}

export interface ArtifactFileWatchdog {
  signal: AbortSignal;
  /** Call only after body bytes have been written successfully to staging. */
  progress(): void;
  dispose(): void;
}

/** One hard total and one inactivity deadline shared by both file transports. */
export function createArtifactFileWatchdog(expectedBytes: number): ArtifactFileWatchdog {
  const controller = new AbortController();
  let disposed = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const abort = (): void => {
    if (!controller.signal.aborted) controller.abort();
  };
  const totalTimer = setTimeout(abort, getArtifactFileHardTimeoutMs(expectedBytes));
  const resetIdleTimer = (): void => {
    if (disposed || controller.signal.aborted) return;
    if (idleTimer !== undefined) {
      const refresh = Reflect.get(idleTimer, 'refresh');
      if (typeof refresh === 'function') {
        Reflect.apply(refresh, idleTimer, []);
        return;
      }
      clearTimeout(idleTimer);
    }
    idleTimer = setTimeout(abort, ARTIFACT_FILE_IDLE_TIMEOUT_MS);
  };
  resetIdleTimer();
  return {
    signal: controller.signal,
    progress: resetIdleTimer,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearTimeout(totalTimer);
      if (idleTimer !== undefined) clearTimeout(idleTimer);
    },
  };
}

/** Size-derived local transfer allowance plus the extractor's independent
 * two-minute child deadline and time to finalize/return the installed identity. */
export function getPackFileInstallTimeoutMs(archiveBytes: number): number {
  if (!Number.isSafeInteger(archiveBytes) || archiveBytes <= 0 || archiveBytes > MAX_PACK_ARCHIVE_BYTES) {
    throw new Error(`pack archive exceeds the ${MAX_PACK_ARCHIVE_BYTES} byte compressed cap`);
  }
  const localTransferBudgetMs = Math.ceil(archiveBytes / PACK_FILE_INSTALL_MINIMUM_BYTES_PER_SECOND * 1000);
  return Math.max(ARTIFACT_TIMEOUT_MS, localTransferBudgetMs + PACK_FILE_INSTALL_WORKER_TIMEOUT_MS + PACK_FILE_INSTALL_FINALIZATION_ALLOWANCE_MS);
}

/** Release only full, offset-zero Buffer backings after their file write. Node
 * v24's HTTP parser copies body packets into dedicated ArrayBuffers, and
 * Electron's IncomingMessage wraps its owned per-chunk ArrayBuffers similarly.
 * Other Buffer views may share pooled or otherwise live storage. */
function releaseDedicatedHttpBodyPacket(chunk: Buffer): void {
  const backing = chunk.buffer;
  if (!(backing instanceof ArrayBuffer) || chunk.byteOffset !== 0 || chunk.byteLength !== backing.byteLength) return;
  const transfer = Reflect.get(ArrayBuffer.prototype, 'transfer');
  if (typeof transfer !== 'function') return;
  try {
    Reflect.apply(transfer, backing, [0]);
  } catch {
    // Compatibility fallback: keep the packet valid and let normal GC reclaim it.
  }
}

/** Hardened production artifact download (plan D8): https-only, credentials
 * omitted, explicit timeout, and the response is refused when its byte
 * length differs from the feed-declared size (the sha256 gate stays the
 * final arbiter either way). */
export async function downloadArtifactBytes(url: string, expectedBytes: number): Promise<Uint8Array> {
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0) {
    throw new Error('feed-declared artifact size must be a positive safe integer');
  }
  if (!isHttpsUrl(url)) {
    throw new Error(`refusing to download a non-https artifact URL: ${url}`);
  }
  const response = await fetchHttpsOnly(url, { timeoutMs: ARTIFACT_TIMEOUT_MS });
  if (!response.ok) {
    throw new Error(`artifact download answered HTTP ${response.status}`);
  }
  const bytes = await readBodyCapped(response, Math.min(expectedBytes, MAX_PACK_ARTIFACT_BYTES));
  if (bytes.byteLength !== expectedBytes) {
    throw new Error(`artifact size mismatch: received ${bytes.byteLength} bytes, feed declares ${expectedBytes}`);
  }
  return bytes;
}

/**
 * Stage one bounded HTTP body in an exclusive, owner-only file. The readable
 * remains backpressured until each file write completes, and only complete
 * offset-zero body buffers are detached after that write has consumed them.
 */
export async function stageArtifactStreamToFile(
  response: Readable,
  expectedBytes: number,
  destination: string,
  deadline: AbortSignal,
  declaredLength: string | string[] | undefined,
  onProgress: () => void = () => {},
): Promise<void> {
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0 || expectedBytes > MAX_PACK_ARTIFACT_FILE_BYTES) {
    throw new Error(`feed-declared artifact size exceeds the ${MAX_PACK_ARTIFACT_FILE_BYTES} byte cap`);
  }
  const contentLength = Array.isArray(declaredLength)
    ? declaredLength.length === 1 ? declaredLength[0] : undefined
    : declaredLength;
  if (declaredLength !== undefined) {
    const parsedLength = contentLength === undefined || !/^\d+$/.test(contentLength) ? Number.NaN : Number(contentLength);
    if (!Number.isSafeInteger(parsedLength) || parsedLength !== expectedBytes) {
      response.destroy();
      throw new Error(`artifact size mismatch: content-length does not match the feed-declared ${expectedBytes} bytes`);
    }
  }
  if (deadline.aborted) {
    response.destroy();
    throw new Error('artifact download timed out');
  }

  let destinationHandle: FileHandle | undefined;
  let destinationCreated = false;
  let failed = false;
  let failure: unknown;
  let received = 0;
  const abortBody = (): void => {
    response.destroy();
  };
  deadline.addEventListener('abort', abortBody, { once: true });
  try {
    destinationHandle = await openFile(destination, 'wx', 0o600);
    destinationCreated = true;
    const handle = destinationHandle;
    const writer = new Writable({
      highWaterMark: ARTIFACT_IO_HIGH_WATER_MARK,
      write(chunk: Buffer, _encoding, callback) {
        if (!Buffer.isBuffer(chunk)) {
          callback(new Error('artifact response contained a non-buffer chunk'));
          return;
        }
        const length = chunk.byteLength;
        if (received + length > expectedBytes || received + length > MAX_PACK_ARTIFACT_FILE_BYTES) {
          callback(new Error(`artifact response exceeds its ${expectedBytes} byte declared size`));
          return;
        }
        const start = received;
        void (async () => {
          let written = 0;
          while (written < length) {
            const result = await handle.write(chunk, written, length - written, start + written);
            if (result.bytesWritten <= 0) throw new Error('artifact file write made no progress');
            written += result.bytesWritten;
          }
          received += length;
          releaseDedicatedHttpBodyPacket(chunk);
          onProgress();
        })().then(
          () => callback(),
          (error: unknown) => callback(error instanceof Error ? error : new Error('artifact file write failed')),
        );
      },
      final(callback) {
        if (received !== expectedBytes) {
          callback(new Error(`artifact size mismatch: received ${received} bytes, feed declares ${expectedBytes}`));
          return;
        }
        callback();
      },
    });
    await pipeline(response, writer);
  } catch (error) {
    response.destroy();
    failed = true;
    failure = error;
  } finally {
    deadline.removeEventListener('abort', abortBody);
    if (destinationHandle !== undefined) {
      try {
        await destinationHandle.close();
      } catch (error) {
        failed = true;
        failure ??= error;
      }
    }
  }
  if (failed || deadline.aborted) {
    if (destinationCreated) {
      try { unlinkSync(destination); } catch { /* no completed file to remove */ }
    }
    if (failure instanceof Error && /artifact (?:size mismatch|response exceeds)/.test(failure.message)) throw failure;
    if (deadline.aborted) throw new Error('artifact download timed out');
    throw new Error('artifact download failed while writing the staged file');
  }
}

/** Download one signed artifact through the Node transport for non-Electron callers. */
export async function downloadArtifactFile(
  url: string,
  expectedBytes: number,
  destination: string,
): Promise<void> {
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0 || expectedBytes > MAX_PACK_ARTIFACT_FILE_BYTES) {
    throw new Error(`feed-declared artifact size exceeds the ${MAX_PACK_ARTIFACT_FILE_BYTES} byte cap`);
  }
  if (!isHttpsUrl(url)) throw new Error('refusing to download a non-https artifact URL');
  const watchdog = createArtifactFileWatchdog(expectedBytes);
  try {
    const response = await fetchHttpsArtifactStream(url, watchdog.signal);
    const status = response.statusCode ?? 0;
    if (status < 200 || status >= 300) {
      response.destroy();
      throw new Error(`artifact download answered HTTP ${status}`);
    }
    await stageArtifactStreamToFile(
      response,
      expectedBytes,
      destination,
      watchdog.signal,
      response.headers['content-length'],
      watchdog.progress,
    );
  } finally {
    watchdog.dispose();
  }
}

/** Incremental SHA-256 and signature verification for a staged archive. */
export async function verifyArtifactFile(
  filePath: string,
  entry: FeedVersionEntry,
  trustedKeys: ReadonlyArray<TrustedKey>,
  archiveHandle?: FileHandle,
): Promise<VerificationResult> {
  let handle = archiveHandle;
  let ownsHandle = false;
  try {
    if (handle === undefined) {
      handle = await openFile(filePath, 'r');
      ownsHandle = true;
    }
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_PACK_ARTIFACT_FILE_BYTES) {
      return { ok: false, detail: `artifact exceeds the ${MAX_PACK_ARTIFACT_FILE_BYTES} byte file cap` };
    }
    if (stat.size !== entry.size_bytes) {
      return { ok: false, detail: `artifact size mismatch: received ${stat.size} bytes, feed declares ${entry.size_bytes}` };
    }
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(256 * 1024);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, stat.size - offset), offset);
      if (bytesRead === 0) {
        return { ok: false, detail: 'staged artifact changed while its digest was being read' };
      }
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    const actual = hash.digest('hex');
    const declared = entry.sha256.toLowerCase();
    if (!SHA256_HEX_RE.test(declared) || actual !== declared) {
      return {
        ok: false,
        detail: `sha256 digest mismatch: downloaded artifact digest ${actual} does not match the feed entry digest ${entry.sha256}`,
      };
    }
    return verifyFeedEntrySignature(entry, trustedKeys);
  } catch {
    return { ok: false, detail: 'could not read the staged artifact for digest verification' };
  } finally {
    if (ownsHandle && handle !== undefined) {
      try { await handle.close(); } catch { /* no descriptor remains to close */ }
    }
  }
}

/** Production install leg: POST the verified zip to the app's own loopback
 * pack-install route, so the C8 guards and supersede semantics apply
 * unchanged. Needs the loopback base URL and the per-launch token. The
 * route's response carries pack_id (required by the OpenAPI
 * InstallPackResponse) alongside version; both are parsed so the caller can
 * verify the installed identity (#278). */
export function loopbackPackInstaller(
  baseUrl: string,
  token: string,
  tokenHeaderName: string,
): (zipBytes: Uint8Array, filename: string) => Promise<{ packId: string; version: string }> {
  return async (zipBytes: Uint8Array, filename: string) => {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(zipBytes)], { type: 'application/zip' }), filename);
    const response = await fetch(`${baseUrl}/packs/install`, {
      method: 'POST',
      credentials: 'omit',
      headers: { [tokenHeaderName]: token },
      body: form,
      signal: AbortSignal.timeout(ARTIFACT_TIMEOUT_MS),
    });
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`pack install answered HTTP ${response.status}: ${detail.slice(0, 300)}`);
    }
    const body = (await response.json()) as { pack_id?: string; version?: string };
    return { packId: body.pack_id ?? '', version: body.version ?? '' };
  };
}

/** Stream a staged ZIP into the authenticated loopback installer without Blob or archive buffering. */
export function loopbackPackInstallerFile(
  baseUrl: string,
  token: string,
  tokenHeaderName: string,
): (
  archivePath: string,
  filename: string,
  archiveHandle?: FileHandle,
  expectedBytes?: number,
) => Promise<{ packId: string; version: string }> {
  return async (archivePath, filename, suppliedHandle, expectedBytes) => {
    let target: URL;
    try {
      target = new URL('/packs/install', baseUrl);
    } catch {
      throw new Error('pack install loopback URL is invalid');
    }
    const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
    if (target.protocol !== 'http:' || !loopbackHosts.has(target.hostname) || target.username !== '' || target.password !== '') {
      throw new Error('pack install target must be the local HTTP loopback service');
    }
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(tokenHeaderName)) {
      throw new Error('desktop token header name is invalid');
    }
    const safeFilename = path.basename(filename.replaceAll('\\', '/'));
    if (!safeFilename.toLowerCase().endsWith('.zip') || /[\u0000-\u001f\u007f]/.test(safeFilename)) {
      throw new Error('pack install accepts a safe .zip filename');
    }
    let ownedHandle: FileHandle | undefined;
    try {
      const handle = suppliedHandle ?? (ownedHandle = await openFile(archivePath, 'r'));
      const stat = await handle.stat();
      if (!stat.isFile()) throw new Error('not a file');
      const archiveSize = stat.size;
      if (expectedBytes !== undefined && archiveSize !== expectedBytes) {
        throw new Error('staged pack archive size changed after verification');
      }
      if (!Number.isSafeInteger(archiveSize) || archiveSize <= 0 || archiveSize > MAX_PACK_ARCHIVE_BYTES) {
        throw new Error(`pack archive exceeds the ${MAX_PACK_ARCHIVE_BYTES} byte compressed cap`);
      }
      const boundary = `----trainingapp-${randomBytes(18).toString('hex')}`;
      const quotedName = safeFilename.replaceAll('"', '_');
      const prefix = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${quotedName}"\r\nContent-Type: application/zip\r\n\r\n`,
        'utf8',
      );
      const suffix = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
      const contentLength = prefix.length + archiveSize + suffix.length;
      const timeoutMs = getPackFileInstallTimeoutMs(archiveSize);
      const request = http.request(target, {
        method: 'POST',
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          'content-length': contentLength,
          [tokenHeaderName]: token,
        },
        timeout: timeoutMs,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const responseResult = new Promise<{ status: number; body: string }>((resolve, reject) => {
        request.once('response', (response) => {
          const chunks: Buffer[] = [];
          let received = 0;
          response.on('data', (value: Buffer) => {
            const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
            received += chunk.length;
            if (received > 64 * 1024) {
              response.destroy(new Error('pack install response exceeds its read bound'));
              return;
            }
            chunks.push(chunk);
          });
          response.once('end', () => {
            const status = response.statusCode ?? 0;
            resolve({ status, body: Buffer.concat(chunks).toString('utf8') });
            if (status < 200 || status >= 300) request.destroy();
          });
          response.once('error', () => reject(new Error('pack install response could not be read')));
        });
        request.once('error', () => reject(new Error('pack install request failed')));
      });
      request.once('timeout', () => request.destroy(new Error('pack install request timed out')));
      const sendPromise = (async (): Promise<void> => {
        // Reuse one bounded backing buffer. Awaiting each ClientRequest write
        // callback means Node has consumed that view before it is overwritten.
        const block = Buffer.allocUnsafe(32 * 1024);
        const writeChunk = (chunk: Buffer): Promise<void> => new Promise((resolve, reject) => {
          request.write(chunk, (error?: Error | null) => error == null ? resolve() : reject(error));
        });
        await writeChunk(prefix);
        let offset = 0;
        while (offset < archiveSize) {
          const { bytesRead } = await handle.read(block, 0, Math.min(block.length, archiveSize - offset), offset);
          if (bytesRead === 0) throw new Error('staged pack archive changed while it was being sent');
          await writeChunk(block.subarray(0, bytesRead));
          offset += bytesRead;
        }
        await writeChunk(suffix);
        await new Promise<void>((resolve, reject) => {
          const onError = (error: Error): void => reject(error);
          request.once('error', onError);
          request.end(() => {
            request.removeListener('error', onError);
            resolve();
          });
        });
      })().then(
        () => null,
        () => {
          const failure = new Error('pack install upload failed');
          request.destroy(failure);
          return failure;
        },
      );
      const [responseOutcome, sendFailure] = await Promise.all([
        responseResult.then(
          (value) => ({ value }),
          () => ({ error: true as const }),
        ),
        sendPromise,
      ]);
      if ('error' in responseOutcome) throw new Error('pack install request failed');
      const result = responseOutcome.value;
      if (result.status < 200 || result.status >= 300) {
        throw new Error(`pack install answered HTTP ${result.status}: ${result.body.slice(0, 300)}`);
      }
      if (sendFailure !== null) throw sendFailure;
      let responseBody: { pack_id?: unknown; version?: unknown };
      try {
        responseBody = JSON.parse(result.body) as { pack_id?: unknown; version?: unknown };
      } catch {
        throw new Error('pack install returned malformed JSON');
      }
      if (typeof responseBody.pack_id !== 'string' || typeof responseBody.version !== 'string') {
        throw new Error('pack install response omitted its installed identity');
      }
      return { packId: responseBody.pack_id, version: responseBody.version };
    } catch (error) {
      if (error instanceof Error && /^(pack install|pack archive|staged pack)/.test(error.message)) throw error;
      throw new Error('pack install failed while sending the staged archive');
    } finally {
      if (ownedHandle !== undefined) {
        try { await ownedHandle.close(); } catch { /* no descriptor remains to close */ }
      }
    }
  };
}

/** Download-verify-install composition (plan R3 coverage note): the verified
 * pieces are individually tested — `verifyArtifactBytes` (frozen C3),
 * `extractPackZip` + `PackManager.install` (C8 suite; production wiring
 * posts the zip to the loopback `POST /packs/install` with the launch token
 * so the C8 guards and supersede semantics apply unchanged). The signed
 * `entry` (not the camelCase candidate) is what gets re-verified. */
export async function applyPackUpdate(
  candidate: PackUpdateCandidate,
  entry: FeedVersionEntry,
  deps: ApplyUpdateDeps,
  trustedKeys: ReadonlyArray<TrustedKey>,
): Promise<ApplyUpdateResult> {
  if (deps.downloadArtifactFile !== undefined && deps.installZipFile !== undefined) {
    let tempDir: string;
    try {
      tempDir = mkdtempSync(path.join(os.tmpdir(), 'pack-update-'));
    } catch {
      return { applied: false, reason: 'could not create private update staging' };
    }
    const artifactPath = path.join(tempDir, 'artifact.zip');
    let outcome: ApplyUpdateResult;
    let artifactHandle: FileHandle | undefined;
    try {
      await deps.downloadArtifactFile(candidate.downloadUrl, candidate.sizeBytes, artifactPath);
      let stagedHandle: FileHandle;
      try {
        stagedHandle = await openFile(artifactPath, 'r');
        artifactHandle = stagedHandle;
      } catch {
        throw new Error('download did not produce a staged artifact file');
      }
      let size: number;
      try {
        const stat = await stagedHandle.stat();
        if (!stat.isFile()) throw new Error('not a regular file');
        size = stat.size;
      } catch {
        throw new Error('download did not produce a staged artifact file');
      }
      if (size !== candidate.sizeBytes) {
        throw new Error(`artifact size mismatch: received ${size} bytes, feed declares ${candidate.sizeBytes}`);
      }
      const verdict = await verifyArtifactFile(artifactPath, entry, trustedKeys, stagedHandle);
      if (!verdict.ok) {
        outcome = { applied: false, reason: `update refused: ${verdict.detail ?? 'verification failed'}` };
      } else {
        const installed = await deps.installZipFile(
          artifactPath,
          `${candidate.packId}-${candidate.availableVersion}.zip`,
          stagedHandle,
          candidate.sizeBytes,
        );
        if (installed.packId !== candidate.packId || installed.version !== candidate.availableVersion) {
          outcome = {
            applied: false,
            version: installed.version,
            reason:
              `install identity mismatch: requested ${candidate.packId}@${candidate.availableVersion} but ` +
              `${installed.packId}@${installed.version} was installed; removal of the substituted pack is left to the caller`,
          };
        } else {
          outcome = { applied: true, version: installed.version };
        }
      }
    } catch (err) {
      outcome = { applied: false, reason: `artifact install failed: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (artifactHandle !== undefined) {
      try {
        await artifactHandle.close();
      } catch {
        console.warn('[trainingapp-desktop] could not close private update staging file');
      }
    }
    try {
      rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      console.warn('[trainingapp-desktop] could not remove private update staging files');
    }
    return outcome;
  }

  if (deps.downloadArtifact === undefined || deps.installPack === undefined) {
    return { applied: false, reason: 'file-backed update dependencies are incomplete' };
  }
  let artifact: Uint8Array;
  try {
    artifact = await deps.downloadArtifact(candidate.downloadUrl, candidate.sizeBytes);
  } catch (err) {
    return { applied: false, reason: `artifact download failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (artifact.byteLength > MAX_PACK_ARTIFACT_BYTES) {
    return { applied: false, reason: `feed-declared artifact size exceeds the ${MAX_PACK_ARTIFACT_BYTES} byte legacy byte-buffer cap` };
  }
  const verdict = verifyArtifactBytes(artifact, entry, trustedKeys);
  if (!verdict.ok) {
    return { applied: false, reason: `update refused: ${verdict.detail ?? 'verification failed'}` };
  }
  try {
    const installed = await deps.installPack(artifact, `${candidate.packId}-${candidate.availableVersion}.zip`);
    // #278 post-install identity check: the download was digest-verified
    // against the signed entry, but the INSTALL leg goes through the
    // loopback pack route, and a substituted artifact (a different pack id
    // or version landing in the registry) must never be reported as the
    // requested update. Removal of the substituted pack is left to the
    // caller (documented in the reason; ADR-0010 residuals).
    if (installed.packId !== candidate.packId || installed.version !== candidate.availableVersion) {
      return {
        applied: false,
        version: installed.version,
        reason:
          `install identity mismatch: requested ${candidate.packId}@${candidate.availableVersion} but ` +
          `${installed.packId}@${installed.version} was installed; removal of the substituted pack is left to the caller`,
      };
    }
    return { applied: true, version: installed.version };
  } catch (err) {
    return { applied: false, reason: `install failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}
