// Shared pack-signature vectors, desktop leg (trace browser-training-parity AC2).
// contracts/pack-signature-vectors.json is consumed identically by
// web_ui/src/lib/packs/__tests__/pack-signature-vectors.test.ts and
// tests/test_pack_signature_vectors.py.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { canonicalManifestBytes, verifyPackSignature } from '../../main/backend/packs/pack-extract.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.resolve(here, '..', '..', '..', 'contracts', 'pack-signature-vectors.json');

interface VectorFile {
  vectors: Array<{ id: string; manifest_b64: string; signature: unknown; trusted: Array<{ key_id: string; public_key: string }>; ok: boolean }>;
  canonical: Array<{ id: string; manifest_b64: string; canonical_hex: string }>;
  canonical_rejected: Array<{ id: string; manifest_b64: string }>;
}

const data = JSON.parse(fs.readFileSync(FILE, 'utf8')) as VectorFile;

describe('contracts/pack-signature-vectors.json (desktop verifier)', () => {
  it('has both accept and refuse vectors and the expected keys (not vacuous)', () => {
    expect(data.vectors.length).toBeGreaterThan(0);
    expect(data.canonical.length).toBeGreaterThan(0);
    expect(data.canonical_rejected.length).toBeGreaterThan(0);
    expect(data.vectors.some((vec) => vec.ok)).toBe(true);
    expect(data.vectors.filter((vec) => !vec.ok).length).toBeGreaterThan(10);
    for (const vec of data.vectors) {
      expect(typeof vec.id).toBe('string');
      expect(typeof vec.manifest_b64).toBe('string');
      expect(typeof vec.ok).toBe('boolean');
      expect(Array.isArray(vec.trusted)).toBe(true);
      expect('signature' in vec).toBe(true);
    }
    for (const c of data.canonical) {
      expect(typeof c.manifest_b64).toBe('string');
      expect(typeof c.canonical_hex).toBe('string');
    }
  });

  // PR 144 review F9: nothing else ties the committed corpus to its generator.
  // A byte-level regen diff is impossible (the RSA key behind the one
  // key-type-gate vector is generated per run; ed25519 keys and signatures are
  // deterministic), so regenerate to a temp file and compare everything except
  // that single key's bytes: ids, verdicts, signatures, manifests, canonical
  // forms and counts must all match.
  it('matches what contracts/tests/gen-pack-signature-vectors.mjs regenerates', () => {
    const generator = path.resolve(here, '..', '..', '..', 'contracts', 'tests', 'gen-pack-signature-vectors.mjs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-sig-vectors-'));
    try {
      const out = path.join(dir, 'regenerated.json');
      const run = spawnSync(process.execPath, [generator, out], { encoding: 'utf8' });
      expect(run.status, run.stderr).toBe(0);
      const regenerated = JSON.parse(fs.readFileSync(out, 'utf8')) as VectorFile;
      // An ed25519 SPKI base64 starts MCow; the per-run RSA SPKI starts MIIB.
      const isRsaKey = (key: string, value: unknown): value is string =>
        key === 'public_key' && typeof value === 'string' && value.startsWith('MIIB');
      const maskRsa = (file: VectorFile): VectorFile =>
        JSON.parse(JSON.stringify(file, (key, value: unknown) => (isRsaKey(key, value) ? '<per-run-rsa-key>' : value))) as VectorFile;
      expect(JSON.stringify(maskRsa(data))).toContain('<per-run-rsa-key>');
      expect(regenerated.vectors.length).toBe(data.vectors.length);
      expect(regenerated.canonical.length).toBe(data.canonical.length);
      expect(regenerated.canonical_rejected).toEqual(data.canonical_rejected);
      expect(maskRsa(regenerated)).toEqual(maskRsa(data));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(data.vectors.map((vec) => [vec.id, vec] as const))('verdict %s', (_id, vec) => {
    const res = verifyPackSignature(Buffer.from(vec.manifest_b64, 'base64'), vec.signature ?? undefined, vec.trusted);
    expect(res.ok, res.detail ?? '').toBe(vec.ok);
  });

  it('refuses oversized Ed25519 signatures before Base64 matching and still accepts a valid signature', () => {
    const valid = data.vectors.find((vec) => vec.id === 'valid-compact')!;
    const manifestBytes = Buffer.from(valid.manifest_b64, 'base64');
    expect(verifyPackSignature(manifestBytes, valid.signature, valid.trusted)).toMatchObject({ ok: true });
    const signature = valid.signature as { algorithm: string; key_id: string; value: string };
    expect(
      verifyPackSignature(manifestBytes, { ...signature, value: `${'A'.repeat(8_000_000)}!` }, valid.trusted),
    ).toEqual({ ok: false, detail: 'signature value is not valid base64' });
  });

  it('refuses trusted public keys with noncanonical Base64 whitespace', () => {
    const valid = data.vectors.find((vec) => vec.id === 'valid-compact')!;
    const trusted = valid.trusted.map((key) => ({
      ...key,
      public_key: `${key.public_key.slice(0, 8)} ${key.public_key.slice(8)}`,
    }));
    expect(
      verifyPackSignature(Buffer.from(valid.manifest_b64, 'base64'), valid.signature, trusted).ok,
    ).toBe(false);
  });

  it.each(data.canonical.map((c) => [c.id, c] as const))('canonical bytes %s', (_id, c) => {
    expect(Buffer.from(canonicalManifestBytes(Buffer.from(c.manifest_b64, 'base64'))).toString('hex')).toBe(c.canonical_hex);
  });

  it.each(data.canonical_rejected.map((c) => [c.id, c] as const))('rejects malformed Unicode %s', (_id, c) => {
    expect(() => canonicalManifestBytes(Buffer.from(c.manifest_b64, 'base64'))).toThrow(/unpaired surrogate/);
  });

  it('accepts the safe integer boundary and rejects unsafe manifest integers', () => {
    expect(() => canonicalManifestBytes(Buffer.from('{"chunking":{"size":9007199254740991}}'))).not.toThrow();
    for (const value of ['9007199254740992', '9007199254740993', '256.0', '256.00000000000001', '2.56e2', '-0.0']) {
      expect(() => canonicalManifestBytes(Buffer.from(`{"chunking":{"size":${value}}}`))).toThrow(
        /unsafe or non-integer number/,
      );
    }
  });

  it('rejects numeric tokens hidden by duplicate JSON members', () => {
    for (const raw of [
      '{"chunking":{"size":256.0,"size":256}}',
      '{"signature":{"extension":1e0,"extension":1}}',
    ]) {
      expect(() => canonicalManifestBytes(Buffer.from(raw))).toThrow(/unsafe or non-integer number/);
    }
  });

  it('preserves __proto__ keys and ignores numeric-looking text inside strings', () => {
    const raw = Buffer.from('{"__proto__":{"x":1},"note":"a\\\"1.5","chunking":{"size":-0}}');
    expect(canonicalManifestBytes(raw).toString('utf8')).toBe(
      '{"__proto__":{"x":1},"chunking":{"size":0},"note":"a\\\"1.5"}',
    );
  });

  it('refuses malformed UTF-8 and a leading BOM', () => {
    const malformed = Buffer.concat([Buffer.from('{"name":"'), Buffer.from([0xff]), Buffer.from('"}')]);
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{}')]);
    expect(() => canonicalManifestBytes(malformed)).toThrow(/not valid JSON/);
    expect(() => canonicalManifestBytes(bom)).toThrow(/not valid JSON/);
  });

  it('refuses a valid signature after a numeric token is changed to an equivalent fraction', () => {
    const valid = data.vectors.find((vec) => vec.id === 'valid-compact')!;
    const original = Buffer.from(valid.manifest_b64, 'base64').toString('utf8');
    expect(original).toContain('"size":256');
    const tampered = Buffer.from(original.replace('"size":256', '"size":256.0'));
    expect(verifyPackSignature(tampered, valid.signature, valid.trusted).ok).toBe(false);
  });
});
