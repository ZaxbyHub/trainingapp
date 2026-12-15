// packs/pack-extract.ts — the extraction-safety + pack-security core
// (issue #75, C8).
//
// One module owns every hardening invariant for the Node backend's pack
// installation seam, so the zip-upload extractor (surface.ts -> extractPackZip)
// and PackManager's install-time gates share a single implementation instead
// of drifting:
//
//   S1  config-driven limits (TRAININGAPP_PACKS_* env, BackendHostConfig
//       .packsSecurity overrides) with the issue's defaults: 2 GiB total
//       uncompressed, 5000 entries, 100:1 compression ratio,
//   S2  safeEntryName/ensureContained — every archive entry is validated by
//       RESOLVED-PATH containment, not token shape (fixes the drive-relative
//       'E:../x' escape class: a segment like 'E:..' is not '..' but
//       path.win32.join treats it as a new anchor, discarding the root),
//   S3  declared-size / declared-ratio / entry-count pre-filter via a minimal
//       ZIP32 central-directory parser that runs BEFORE JSZip ever
//       decompresses (bit-3 data descriptors corrupt LOCAL headers only; the
//       central directory stays authoritative),
//   S4  symlink entries refused (raw unix mode AND the JSZip-parsed view),
//   S5  the post-hoc written-bytes cap kept as the unspoofable backstop
//       (declared metadata is spoofable; bytes actually written are not),
//   S6  the manifest embedding-model pin, index stamps, and the opt-in
//       ed25519 detached-signature gate (consumed by PackManager).
//
// Issue #320 AC3: the S2-S5 EXTRACTION pipeline (central-directory
// pre-filter, name/symlink/containment guards, decompression, written-bytes
// backstop) now runs in a child OS process — pack-extract-child.ts, launched
// by the pack runner pack-worker.ts — so no untrusted archive byte is
// decompressed in the privileged process. This module keeps the public
// extractPackZip entry (a bridge to the runner), the config surface, and the
// S2/S3 helpers PackManager and the frozen checks import.
//
// Python twin: pack_extract.py (api_server + pack_manager); packtool twin:
// packtool/build/pack-json.ts. Desktop and packtool are separate npm packages
// with no workspace root, so the sharing is behavioral parity pinned by the
// frozen checks + the cross-backend suites (disclosed in the #75 PR body).
import path from 'node:path';
import fs from 'node:fs';
import { createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { PackManagerError } from '../store/pack-manager.js';
import { modelIdMatches as canonicalModelIdMatches } from './pack-model-id.js';
import {
  DEFAULT_PACKS_MAX_COMPRESSION_RATIO as SHARED_MAX_COMPRESSION_RATIO,
  DEFAULT_PACKS_MAX_ENTRIES as SHARED_MAX_ENTRIES,
  DEFAULT_PACKS_MAX_UNCOMPRESSED_BYTES as SHARED_MAX_UNCOMPRESSED_BYTES,
  checkEntryName,
  enforceDeclaredLimits as sharedEnforceDeclaredLimits,
  isSymlinkMode,
  isZipFilename as sharedIsZipFilename,
  parseCentralDirectory,
  type CentralDirectoryEntry as SharedCentralDirectoryEntry,
  type PackSecurityLimits as SharedPackSecurityLimits,
} from './pack-archive-rules.js';
import { extractPackZipFileOutOfProcess, extractPackZipOutOfProcess } from './pack-worker.js';
import { MAX_PACK_ARCHIVE_BYTES } from './pack-size-limits.js';

/** Refusal factory for the shared rules: every refusal is a PackManagerError. */
const packError = (message: string): Error => new PackManagerError(message);

// --------------------------------------------------------------------- //
// S1 — limits + config surface
// --------------------------------------------------------------------- //

/** Default total-uncompressed cap per archive (2 GiB, the issue's default). */
export const DEFAULT_PACKS_MAX_UNCOMPRESSED_BYTES = SHARED_MAX_UNCOMPRESSED_BYTES;
/** Default entry-count cap per archive (the issue's default). */
export const DEFAULT_PACKS_MAX_ENTRIES = SHARED_MAX_ENTRIES;
/** Default aggregate declared compression-ratio cap (100:1, new in #75). */
export const DEFAULT_PACKS_MAX_COMPRESSION_RATIO = SHARED_MAX_COMPRESSION_RATIO;
/**
 * The embedding-model pin gate target (ADR-0006). Packtool stamps basenames;
 * the Python settings default 'BAAI/bge-small-en-v1.5' canonicalizes to this
 * same basename. NOT embedder-derived: the gate target is config, not
 * whichever embedder instance happens to be attached.
 */
export const DEFAULT_PACK_EMBEDDING_MODEL_ID = 'bge-small-en-v1.5';

export const PACKS_MAX_UNCOMPRESSED_BYTES_ENV = 'TRAININGAPP_PACKS_MAX_UNCOMPRESSED_BYTES';
export const PACKS_MAX_ENTRIES_ENV = 'TRAININGAPP_PACKS_MAX_ENTRIES';
export const PACKS_MAX_COMPRESSION_RATIO_ENV = 'TRAININGAPP_PACKS_MAX_COMPRESSION_RATIO';
export const PACKS_REQUIRE_SIGNATURE_ENV = 'TRAININGAPP_PACKS_REQUIRE_SIGNATURE';
export const PACKS_TRUSTED_KEYS_ENV = 'TRAININGAPP_PACKS_TRUSTED_KEYS';
export const PACKS_EMBEDDING_MODEL_ID_ENV = 'TRAININGAPP_PACKS_EMBEDDING_MODEL_ID';

/** Extraction limits (the S3/S5 knobs; shared with the browser extractor). */
export type PackSecurityLimits = SharedPackSecurityLimits;

/** One trusted signing key: key_id selects it, public_key is base64 DER SPKI. */
export interface TrustedPackKey {
  key_id: string;
  /** base64-encoded DER SubjectPublicKeyInfo (ed25519). */
  public_key: string;
}

/** Config-shaped overrides (BackendHostConfig.packsSecurity / PackManager option). */
export interface PacksSecurityOverrides {
  embeddingModelId?: string;
  maxUncompressedBytes?: number;
  maxEntries?: number;
  maxCompressionRatio?: number;
  requireSignature?: boolean;
  trustedKeys?: TrustedPackKey[];
}

/** Fully-resolved packs security config (every field concrete). */
export interface ResolvedPacksSecurity extends PackSecurityLimits {
  embeddingModelId: string;
  requireSignature: boolean;
  trustedKeys: TrustedPackKey[];
}

function envInt(env: Record<string, string | undefined>, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) {
    console.error(`[pack-extract] ignoring invalid ${key}=${raw}; using the default ${fallback}`);
    return fallback;
  }
  return value;
}

function envFloat(env: Record<string, string | undefined>, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const value = Number.parseFloat(raw);
  if (!Number.isFinite(value) || value <= 0) {
    console.error(`[pack-extract] ignoring invalid ${key}=${raw}; using the default ${fallback}`);
    return fallback;
  }
  return value;
}

function envBool(env: Record<string, string | undefined>, key: string): boolean {
  const raw = env[key];
  if (raw === undefined) return false;
  const value = raw.trim().toLowerCase();
  return value === '1' || value === 'true';
}

/**
 * The first key_id that appears more than once, or null when all are unique.
 *
 * A duplicated key_id makes the trusted keyset ambiguous: the config says the
 * key_id selects the signing key, and two entries answering to one id cannot
 * both be intended. It is a CONFIGURATION error, refused wherever it is
 * detected, rather than something a gate resolves by picking a winner.
 *
 * This is what removes the long-standing TS-vs-python disagreement at the
 * signature gate (issue #225). The TS twins took first-match and python looped
 * every matching key, so a retired key reusing a key_id was a false-accept on
 * one side and a false-reject on the other. Refusing the duplicate at load and
 * again at the gate makes the ambiguous case unreachable.
 *
 * Mirrored verbatim by `duplicate_trusted_key_id` in `pack_extract.py`,
 * `packtool/build/pack-json.ts` and `web_ui/src/lib/packs/pack-verify.ts`.
 */
export function duplicateTrustedKeyId(
  trustedKeys: ReadonlyArray<{ key_id: string }>,
): string | null {
  const seen = new Set<string>();
  for (const key of trustedKeys) {
    if (seen.has(key.key_id)) return key.key_id;
    seen.add(key.key_id);
  }
  return null;
}

function envTrustedKeys(env: Record<string, string | undefined>): TrustedPackKey[] {
  const raw = env[PACKS_TRUSTED_KEYS_ENV];
  if (raw === undefined || raw.trim().length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('not a JSON array');
    const keys: TrustedPackKey[] = parsed
      .filter(
        (entry): entry is { key_id: string; public_key: string } =>
          typeof entry === 'object' &&
          entry !== null &&
          typeof (entry as Record<string, unknown>)['key_id'] === 'string' &&
          typeof (entry as Record<string, unknown>)['public_key'] === 'string',
      )
      .map((entry) => ({ key_id: entry.key_id, public_key: entry.public_key }));
    // Refused at CONFIG LOAD, before any pack is offered, so a bad keyset
    // cannot sit latent until the first signed pack arrives (issue #225).
    const duplicate = duplicateTrustedKeyId(keys);
    if (duplicate !== null) {
      throw new Error(
        `more than one entry with key_id ${JSON.stringify(duplicate)}; a duplicated key_id is ambiguous and is refused`,
      );
    }
    return keys;
  } catch (error) {
    // Fail-closed: malformed keyset trusts NOTHING (with requireSignature on,
    // every pack is refused); visibility via stderr, never a host crash.
    console.error(
      `[pack-extract] ignoring invalid ${PACKS_TRUSTED_KEYS_ENV}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return [];
  }
}

/**
 * Resolve the packs-security config: explicit overrides beat the
 * TRAININGAPP_PACKS_* env seam beat the defaults.
 */
export function resolvePacksSecurity(
  env: Record<string, string | undefined>,
  overrides?: PacksSecurityOverrides,
): ResolvedPacksSecurity {
  return {
    maxUncompressedBytes: overrides?.maxUncompressedBytes ?? envInt(env, PACKS_MAX_UNCOMPRESSED_BYTES_ENV, DEFAULT_PACKS_MAX_UNCOMPRESSED_BYTES),
    maxEntries: overrides?.maxEntries ?? envInt(env, PACKS_MAX_ENTRIES_ENV, DEFAULT_PACKS_MAX_ENTRIES),
    maxCompressionRatio:
      overrides?.maxCompressionRatio ??
      envFloat(env, PACKS_MAX_COMPRESSION_RATIO_ENV, DEFAULT_PACKS_MAX_COMPRESSION_RATIO),
    requireSignature: overrides?.requireSignature ?? envBool(env, PACKS_REQUIRE_SIGNATURE_ENV),
    trustedKeys: overrides?.trustedKeys ?? envTrustedKeys(env),
    embeddingModelId:
      overrides?.embeddingModelId ??
      (env[PACKS_EMBEDDING_MODEL_ID_ENV]?.trim() || undefined) ??
      DEFAULT_PACK_EMBEDDING_MODEL_ID,
  };
}

/** Limits for one extraction call (undefined fields fall back to env+defaults). */
export function resolvePackLimits(
  env: Record<string, string | undefined>,
  limits?: Partial<PackSecurityLimits>,
): PackSecurityLimits {
  const resolved = resolvePacksSecurity(env);
  return {
    maxUncompressedBytes: limits?.maxUncompressedBytes ?? resolved.maxUncompressedBytes,
    maxEntries: limits?.maxEntries ?? resolved.maxEntries,
    maxCompressionRatio: limits?.maxCompressionRatio ?? resolved.maxCompressionRatio,
  };
}

// --------------------------------------------------------------------- //
// S2 — entry-name + containment guards
// --------------------------------------------------------------------- //

/**
 * Refuse entry names that are empty, contain backslashes, are root-relative
 * ('/x') or drive-relative/absolute ('E:../x', 'C:/x' — the C1 escape class),
 * carry '..'/'.' segments, or embed NUL/control characters.
 * Throws PackManagerError with the frozen 'unsafe archive entry path' wording
 * (the rule lives in ./pack-archive-rules.ts, shared with the browser).
 */
export function safeEntryName(name: string): string {
  return checkEntryName(name, packError);
}

/**
 * True when `target` resolves strictly INSIDE `root` (not the root itself).
 * path.relative normalizes both sides first, so a trailing separator on
 * either path cannot forge containment (the classic startswith bug); an
 * absolute or '..'-escaping relative result is a refusal.
 */
export function ensureContained(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function isZipFilename(filename: string): boolean {
  return sharedIsZipFilename(filename);
}

export function isSymlinkEntry(unixPermissions: number | string | undefined): boolean {
  // Unix-style archives carry the file mode: S_IFLNK = 0o120000 marks a
  // symlink. DOS-style archives have no symlink representation (directory
  // entries carry the dosPermissions dir bit and are skipped via entry.dir
  // before this check matters).
  return isSymlinkMode(unixPermissions);
}

// --------------------------------------------------------------------- //
// S3 — ZIP32 central-directory parser (declared-metadata pre-filter); the
// parser and limits live in ./pack-archive-rules.ts (shared with the browser)
// --------------------------------------------------------------------- //

/** One central-directory record, as declared by the archive. */
export type CentralDirectoryEntry = SharedCentralDirectoryEntry;

/**
 * Walk the ZIP32 central directory of `buf` and return every declared entry
 * (names, sizes, modes). ZIP64 markers and duplicate names are refused; see
 * parseCentralDirectory in ./pack-archive-rules.ts.
 */
export function parseZip32CentralDirectory(buf: Buffer, filename: string): CentralDirectoryEntry[] {
  return parseCentralDirectory(buf, filename, packError).entries;
}

/**
 * Declared-metadata pre-filter (G4/G5, plan S3): entry count, total declared
 * uncompressed size, and aggregate declared compression ratio over the raw
 * central directory — all BEFORE any decompression work.
 */
export function enforceDeclaredLimits(
  entries: CentralDirectoryEntry[],
  limits: PackSecurityLimits,
  filename: string,
): void {
  sharedEnforceDeclaredLimits(entries, limits, filename, packError);
}

// --------------------------------------------------------------------- //
// S6 — embedding-model pin + detached-signature gates (PackManager's twin of
// packtool/build/pack-json.ts; parity pinned by the frozen checks)
// --------------------------------------------------------------------- //

export function modelIdMatches(declared: string, expected: string): boolean {
  return canonicalModelIdMatches(declared, expected);
}

/**
 * Recursively sort object keys (arrays keep order); FAIL-CLOSED on
 * unsafe or non-integer numbers — the pack schema only permits integer numerics, and a
 * float is the one place Node/Python serialization could diverge, so a float
 * makes the signature unverifiable instead of mismatched.
 */
function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (typeof value === 'object' && value !== null) {
    const sorted: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      assertValidUnicode(key);
      sorted[key] = sortKeysDeep((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  if (typeof value === 'number' && !Number.isSafeInteger(value)) {
    throw new PackManagerError(
      `manifest carries the unsafe or non-integer number ${String(value)}; signature canonicalization is fail-closed`,
    );
  }
  if (typeof value === 'string') assertValidUnicode(value);
  return value;
}

function assertValidUnicode(value: string): void {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length && value.charCodeAt(i + 1) >= 0xdc00 && value.charCodeAt(i + 1) <= 0xdfff) {
        i += 1;
        continue;
      }
      throw new PackManagerError('manifest carries an unpaired surrogate');
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      throw new PackManagerError('manifest carries an unpaired surrogate');
    }
  }
}

/**
 * The detached-signature payload: the manifest with its signature block
 * removed, keys recursively sorted, compact separators (',', ':'), raw UTF-8 —
 * byte-identical to the Python twin's
 * `json.dumps(bare, sort_keys=True, separators=(",", ":"), ensure_ascii=False)`.
 */
export function canonicalManifestBytes(manifestBytes: Uint8Array): Buffer {
  let parsed: unknown;
  let rawText: string;
  try {
    rawText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(manifestBytes);
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new PackManagerError(
      `signature canonicalization failed: manifest is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new PackManagerError('signature canonicalization failed: manifest is not a JSON object');
  }
  assertSafeIntegerTokens(rawText);
  const bare = { ...(parsed as Record<string, unknown>) };
  delete bare['signature'];
  return Buffer.from(JSON.stringify(sortKeysDeep(bare)), 'utf8');
}

/** JSON.parse loses number syntax before the signature payload is formed. */
function assertSafeIntegerTokens(raw: string): void {
  let inString = false;
  for (let i = 0; i < raw.length; i += 1) {
    const char = raw[i]!;
    if (inString) {
      if (char === '\\') i += 1;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char !== '-' && (char < '0' || char > '9')) continue;
    let end = i + 1;
    while (end < raw.length && /[0-9eE+.-]/.test(raw[end]!)) end += 1;
    const token = raw.slice(i, end);
    if (!/^-?(?:0|[1-9][0-9]*)$/.test(token) || !Number.isSafeInteger(Number(token))) {
      throw new PackManagerError(
        `manifest carries the unsafe or non-integer number ${token}; signature canonicalization is fail-closed`,
      );
    }
    i = end - 1;
  }
}

export interface SignatureVerification {
  ok: boolean;
  detail?: string;
}

/**
 * Verify a manifest's detached ed25519 signature: algorithm 'ed25519', value
 * base64 over canonicalManifestBytes of the RAW manifest bytes, key_id
 * selecting a trusted key (base64 DER SPKI). FAIL-CLOSED on every malformed
 * input — a refusal, never an exception leak.
 */
export function verifyPackSignature(
  manifestBytes: Uint8Array,
  signature: unknown,
  trustedKeys: readonly TrustedPackKey[],
): SignatureVerification {
  // An ambiguous keyset is a CONFIGURATION fault, not a property of this
  // signature, and it must not be reported as though the pack were at fault.
  // Deliberately the FIRST check, ahead of the signature block itself and every
  // other gate input, so a malformed signature cannot mask a broken keyset.
  // Re-checked at the GATE rather than only at config load because `trustedKeys`
  // is a parameter: a caller that built the list itself bypasses the load-time
  // refusal (issue #225). The python twin orders it identically.
  const duplicate = duplicateTrustedKeyId(trustedKeys);
  if (duplicate !== null) {
    return {
      ok: false,
      detail: `trusted keyset has more than one entry with key_id '${duplicate}'; a duplicated key_id is ambiguous and is refused`,
    };
  }
  if (typeof signature !== 'object' || signature === null) {
    return { ok: false, detail: 'signature block is missing' };
  }
  const block = signature as Record<string, unknown>;
  if (block['algorithm'] !== 'ed25519') {
    return { ok: false, detail: `signature algorithm ${JSON.stringify(block['algorithm'])} is not supported (want 'ed25519')` };
  }
  const keyId = block['key_id'];
  if (typeof keyId !== 'string' || keyId.length === 0) {
    return { ok: false, detail: 'signature key_id is missing' };
  }
  const trusted = trustedKeys.find((key) => key.key_id === keyId);
  if (trusted === undefined) {
    return { ok: false, detail: `signature key_id '${keyId}' is not in the trusted keyset` };
  }
  const value = block['value'];
  if (typeof value !== 'string' || value.length === 0) {
    return { ok: false, detail: 'signature value is missing' };
  }
  if (value.length > 88) {
    return { ok: false, detail: 'signature value is not valid base64' };
  }
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    return { ok: false, detail: 'signature value is not valid base64' };
  }
  let sig: Buffer;
  try {
    sig = Buffer.from(value, 'base64');
  } catch {
    return { ok: false, detail: 'signature value is not valid base64' };
  }
  let canonical: Buffer;
  try {
    canonical = canonicalManifestBytes(manifestBytes);
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
  try {
    if (
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
        trusted.public_key,
      )
    ) {
      return { ok: false, detail: `trusted key ${trusted.key_id} is not valid base64` };
    }
    const key = createPublicKey({
      key: Buffer.from(trusted.public_key, 'base64'),
      format: 'der',
      type: 'spki',
    });
    // Key-type gate (PRR-022, Python-parity): without this, an RSA SPKI in
    // trustedKeys plus an RSA signature VERIFIES (Node's null-digest
    // RSA round-trip), silently widening the documented ed25519-only scheme.
    if (key.asymmetricKeyType !== 'ed25519') {
      return {
        ok: false,
        detail: `trusted key ${trusted.key_id} is not an ed25519 public key (${String(key.asymmetricKeyType)})`,
      };
    }
    return { ok: cryptoVerify(null, canonical, key, sig) };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

// --------------------------------------------------------------------- //
// the hardened extractor — a BRIDGE to the isolated extraction child
// (issue #320 AC3)
// --------------------------------------------------------------------- //

/**
 * Extract a pack zip into a fresh temp directory and return its path. The
 * caller owns cleanup (`fs.rmSync(dir, { recursive: true, force: true })`).
 * Refusals throw PackManagerError with an actionable message.
 *
 * Limits are optional: the two-argument form resolves them from the
 * TRAININGAPP_PACKS_* env seam (config overrides flow through the host).
 *
 * Issue #320 AC3: the untrusted archive is NEVER decompressed in this
 * process. This function only resolves the limits and delegates to the pack
 * runner (pack-worker.ts), which stages the bytes in a parent-owned per-call
 * workspace, extracts them in a child OS process (pack-extract-child.ts —
 * the S2-S5 pipeline moved there message for message), adopts the child's
 * output into a fresh pack-install-* directory, and removes the workspace on
 * every path. A child refusal comes back as the same PackManagerError class,
 * name and message as before the migration.
 */
export async function extractPackZip(
  zip: Uint8Array,
  filename: string,
  limits?: Partial<PackSecurityLimits>,
): Promise<string> {
  return extractPackZipOutOfProcess(zip, filename, resolvePackLimits(process.env, limits));
}

/** Extract an already-staged archive without reading the compressed bytes into memory. */
export async function extractPackZipFile(
  zipPath: string,
  filename: string,
  limits?: Partial<PackSecurityLimits>,
): Promise<string> {
  if (!isZipFilename(filename)) throw new PackManagerError(`${filename}: pack install accepts .zip archives only`);
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(zipPath);
  } catch (error) {
    throw new PackManagerError(`${filename}: could not read staged archive: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!stat.isFile()) throw new PackManagerError(`${filename}: staged archive path is not a regular file`);
  if (stat.size > MAX_PACK_ARCHIVE_BYTES) {
    throw new PackManagerError(`${filename}: archive exceeds the ${MAX_PACK_ARCHIVE_BYTES} byte compressed upload cap`);
  }
  return extractPackZipFileOutOfProcess(zipPath, filename, resolvePackLimits(process.env, limits));
}
