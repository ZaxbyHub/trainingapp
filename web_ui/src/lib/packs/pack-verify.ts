// pack-verify.ts — browser twin of the desktop pack-signature gate
// (desktop/main/backend/packs/pack-extract.ts canonicalManifestBytes /
// verifyPackSignature and the requireSignature gate in
// desktop/main/backend/store/pack-manager.ts), trace browser-training-parity
// AC2.
//
// Same canonical payload (manifest minus `signature`, keys recursively
// sorted, compact separators, raw UTF-8, unsafe or non-integer numbers refused), same
// ed25519-only rule (an RSA or other SPKI in the trusted set never verifies),
// same check order and the same refusal detail text as desktop. The verifier
// is WebCrypto Ed25519 (no dependency). Shared vectors:
// contracts/pack-signature-vectors.json, consumed by the desktop, browser and
// Python suites.
//
// Scope (ADR-0012): the signed manifest binds pack.json and, through each
// docs[] sha256, the slide/knowledge documents. Player JS and media are NOT
// covered by the signature on either runtime; origin isolation of the player
// (AC11) is the control for executable course content.
import { PackManagerError } from './pack-extract-browser';

/** One trusted signing key: key_id selects it, public_key is base64 DER SPKI. */
export interface TrustedPackKey {
  key_id: string;
  /** base64-encoded DER SubjectPublicKeyInfo (ed25519). */
  public_key: string;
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
 * one side and a false-reject on the other. Refusing the duplicate makes the
 * ambiguous case unreachable.
 *
 * This module is a FOURTH copy of the signature gate. The issue named three
 * implementations; `web_ui/src/lib/packs/pack-verify.ts` is live too (imported
 * by pack-update-browser.ts, pack-policy.ts and pack-manifest.ts, and covered
 * by its own signature-vector tests), so leaving it first-match would have
 * recreated exactly the twin drift the change exists to remove.
 *
 * Mirrored verbatim by `duplicate_trusted_key_id` in `pack_extract.py`,
 * `packtool/build/pack-json.ts` and `desktop/main/backend/packs/pack-extract.ts`.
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

export interface SignatureVerification {
  ok: boolean;
  detail?: string;
}

export interface SignaturePolicy {
  requireSignature: boolean;
  trustedKeys: ReadonlyArray<TrustedPackKey>;
}

/**
 * Recursively sort object keys (arrays keep order); FAIL-CLOSED on
 * non-integer numbers, exactly like desktop sortKeysDeep.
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
 * Reject malformed UTF-8 and retain a leading BOM so JSON.parse rejects it.
 */
function decodeLikeNodeBuffer(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

/** The detached-signature payload (byte-identical to desktop canonicalManifestBytes). */
export function canonicalManifestBytes(manifestBytes: Uint8Array): Uint8Array {
  let parsed: unknown;
  let rawText: string;
  try {
    rawText = decodeLikeNodeBuffer(manifestBytes);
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
  return new TextEncoder().encode(JSON.stringify(sortKeysDeep(bare)));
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

// --------------------------------------------------------------------- //
// Strict standard Base64, matching Python's validate=True decoder.
// --------------------------------------------------------------------- //

export function decodeBase64Strict(text: string): Uint8Array {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) {
    throw new Error('invalid base64');
  }
  const decoded = atob(text);
  return Uint8Array.from(decoded, (char) => char.charCodeAt(0));
}

// --------------------------------------------------------------------- //
// SPKI key-type gate (desktop: createPublicKey(...).asymmetricKeyType)
// --------------------------------------------------------------------- //

const KEY_TYPE_BY_OID: Record<string, string> = {
  '2b6570': 'ed25519',
  '2b6571': 'ed448',
  '2b656e': 'x25519',
  '2b656f': 'x448',
  '2a864886f70d010101': 'rsa',
  '2a864886f70d01010a': 'rsa-pss',
  '2a8648ce380401': 'dsa',
  '2a8648ce3d0201': 'ec',
  '2a864886f70d010301': 'dh',
};

/** Read a DER length at `pos`; returns [length, headerBytes] or null. */
function derLength(der: Uint8Array, pos: number): [number, number] | null {
  const first = der[pos];
  if (first === undefined) return null;
  if (first < 0x80) return [first, 1];
  const count = first & 0x7f;
  if (count === 0 || count > 4) return null;
  let length = 0;
  for (let i = 1; i <= count; i += 1) {
    const byte = der[pos + i];
    if (byte === undefined) return null;
    length = length * 256 + byte;
  }
  return [length, 1 + count];
}

/**
 * The SubjectPublicKeyInfo algorithm (Node's asymmetricKeyType names), or
 * null when the bytes are not a DER SPKI: SEQUENCE { SEQUENCE { OID, ... }, BIT STRING }.
 */
export function spkiKeyType(der: Uint8Array): string | null {
  if (der[0] !== 0x30) return null;
  const outer = derLength(der, 1);
  if (outer === null || 1 + outer[1] + outer[0] !== der.length) return null;
  let pos = 1 + outer[1];
  if (der[pos] !== 0x30) return null;
  const algorithm = derLength(der, pos + 1);
  if (algorithm === null) return null;
  pos += 1 + algorithm[1];
  if (der[pos] !== 0x06) return null;
  const oid = derLength(der, pos + 1);
  if (oid === null) return null;
  const start = pos + 1 + oid[1];
  const bytes = der.subarray(start, start + oid[0]);
  if (bytes.length !== oid[0]) return null;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return KEY_TYPE_BY_OID[hex] ?? 'unknown';
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/**
 * Verify an ed25519 signature over `message` with a base64 DER SPKI key.
 * Shared by the pack-manifest gate and the update-feed gate. Never throws.
 */
export async function verifyEd25519(
  message: Uint8Array,
  signature: Uint8Array,
  spkiBase64: string,
): Promise<{ ok: boolean; keyType: string | null; error?: string }> {
  let der: Uint8Array;
  try {
    der = decodeBase64Strict(spkiBase64);
  } catch {
    return { ok: false, keyType: null };
  }
  const keyType = spkiKeyType(der);
  if (keyType !== 'ed25519') return { ok: false, keyType };
  try {
    const key = await crypto.subtle.importKey('spki', toArrayBuffer(der), { name: 'Ed25519' }, false, ['verify']);
    const ok = await crypto.subtle.verify({ name: 'Ed25519' }, key, toArrayBuffer(signature), toArrayBuffer(message));
    return { ok, keyType };
  } catch (error) {
    return { ok: false, keyType, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Verify a manifest's detached ed25519 signature. Same check order and the
 * same refusal details as desktop verifyPackSignature; FAIL-CLOSED on every
 * malformed input (a refusal, never an exception).
 */
export async function verifyPackSignature(
  manifestBytes: Uint8Array,
  signature: unknown,
  trustedKeys: ReadonlyArray<TrustedPackKey>,
): Promise<SignatureVerification> {
  // An ambiguous keyset is a CONFIGURATION fault, not a property of this
  // signature, and it must not be reported as though the pack were at fault.
  // Deliberately the FIRST check, ahead of the signature block itself and every
  // other gate input, so a malformed signature cannot mask a broken keyset.
  // Re-checked at the GATE rather than only at config load because `trustedKeys`
  // is a parameter: a caller that built the list itself bypasses the load-time
  // refusal (issue #225). The python and desktop twins order it identically.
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
  let sig: Uint8Array;
  try {
    sig = decodeBase64Strict(value);
  } catch {
    return { ok: false, detail: 'signature value is not valid base64' };
  }
  let canonical: Uint8Array;
  try {
    canonical = canonicalManifestBytes(manifestBytes);
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
  const result = await verifyEd25519(canonical, sig, trusted.public_key);
  if (result.keyType === null) {
    return { ok: false, detail: `trusted key ${trusted.key_id} is not parseable as DER SPKI` };
  }
  if (result.keyType !== 'ed25519') {
    return { ok: false, detail: `trusted key ${trusted.key_id} is not an ed25519 public key (${result.keyType})` };
  }
  if (result.error !== undefined) return { ok: false, detail: result.error };
  return { ok: result.ok };
}

/** The desktop refusal text of the requireSignature gate (pack-manager.ts). */
export function signatureRequiredMessage(id: string, version: string, detail: string | undefined): string {
  return `${id}@${version} failed signature verification (${detail ?? 'unknown reason'}); a trusted ed25519 pack signature is required`;
}

/**
 * The opt-in require-signature gate: off => resolves (unsigned and even
 * tampered manifests install, desktop parity); on => a manifest without a
 * valid trusted ed25519 signature rejects with a PackManagerError.
 */
export async function enforceSignaturePolicy(manifestBytes: Uint8Array, policy: SignaturePolicy): Promise<void> {
  if (!policy.requireSignature) return;
  let parsed: Record<string, unknown> = {};
  try {
    // Desktop reads the manifest with TextDecoder('utf-8', { fatal: true })
    // (BOM stripped) before the gate; canonicalization keeps the raw bytes.
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes));
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      parsed = value as Record<string, unknown>;
    }
  } catch {
    parsed = {};
  }
  const verification = await verifyPackSignature(manifestBytes, parsed['signature'], policy.trustedKeys);
  if (!verification.ok) {
    const id = typeof parsed['id'] === 'string' ? parsed['id'] : 'pack';
    const version = typeof parsed['version'] === 'string' ? parsed['version'] : 'unknown';
    throw new PackManagerError(signatureRequiredMessage(id, version, verification.detail));
  }
}
