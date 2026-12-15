// @vitest-environment node
// Shared pack-signature vectors, browser leg (trace browser-training-parity AC2):
// the WebCrypto verifier must reach the same verdict as desktop
// (desktop/src/__tests__/pack-signature-vectors.test.ts) and Python
// (tests/test_pack_signature_vectors.py) on contracts/pack-signature-vectors.json.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalManifestBytes, decodeBase64Strict, enforceSignaturePolicy, verifyPackSignature } from '../pack-verify';

const FILE = path.resolve(__dirname, '..', '..', '..', '..', '..', 'contracts', 'pack-signature-vectors.json');

interface VectorFile {
  vectors: Array<{ id: string; manifest_b64: string; signature: unknown; trusted: Array<{ key_id: string; public_key: string }>; ok: boolean }>;
  canonical: Array<{ id: string; manifest_b64: string; canonical_hex: string }>;
  canonical_rejected: Array<{ id: string; manifest_b64: string }>;
}

const data = JSON.parse(fs.readFileSync(FILE, 'utf8')) as VectorFile;
const bytes = (b64: string): Uint8Array => new Uint8Array(Buffer.from(b64, 'base64'));
const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

describe('contracts/pack-signature-vectors.json (browser verifier)', () => {
  // it.each over an empty corpus registers zero tests and passes green, so the
  // corpus must prove it is non-empty and well-shaped (PR 144 review F12).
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

  it.each(data.vectors.map((vec) => [vec.id, vec] as const))('verdict %s', async (_id, vec) => {
    const res = await verifyPackSignature(bytes(vec.manifest_b64), vec.signature ?? undefined, vec.trusted);
    expect(res.ok, res.detail ?? '').toBe(vec.ok);
  });

  it.each(data.canonical.map((c) => [c.id, c] as const))('canonical bytes %s', (_id, c) => {
    expect(hex(canonicalManifestBytes(bytes(c.manifest_b64)))).toBe(c.canonical_hex);
  });

  it.each(data.canonical_rejected.map((c) => [c.id, c] as const))('rejects malformed Unicode %s', (_id, c) => {
    expect(() => canonicalManifestBytes(bytes(c.manifest_b64))).toThrow(/unpaired surrogate/);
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
    expect(Buffer.from(canonicalManifestBytes(raw)).toString('utf8')).toBe(
      '{"__proto__":{"x":1},"chunking":{"size":0},"note":"a\\\"1.5"}',
    );
  });

  it('refuses malformed UTF-8 and a leading BOM', () => {
    const malformed = Buffer.concat([Buffer.from('{"name":"'), Buffer.from([0xff]), Buffer.from('"}')]);
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{}')]);
    expect(() => canonicalManifestBytes(malformed)).toThrow(/not valid JSON/);
    expect(() => canonicalManifestBytes(bom)).toThrow(/not valid JSON/);
  });

  it('refuses a valid signature after a numeric token is changed to an equivalent fraction', async () => {
    const valid = data.vectors.find((vec) => vec.id === 'valid-compact')!;
    const original = Buffer.from(valid.manifest_b64, 'base64').toString('utf8');
    expect(original).toContain('"size":256');
    const tampered = Buffer.from(original.replace('"size":256', '"size":256.0'));
    await expect(verifyPackSignature(tampered, valid.signature, valid.trusted)).resolves.toMatchObject({ ok: false });
  });

  it('the require-signature gate passes a valid manifest and refuses a tampered one', async () => {
    const valid = data.vectors.find((vec) => vec.id === 'valid-compact')!;
    const tampered = data.vectors.find((vec) => vec.id === 'tampered-name')!;
    const policy = { requireSignature: true, trustedKeys: valid.trusted };
    await expect(enforceSignaturePolicy(bytes(valid.manifest_b64), policy)).resolves.toBeUndefined();
    await expect(enforceSignaturePolicy(bytes(tampered.manifest_b64), policy)).rejects.toMatchObject({
      name: 'PackManagerError',
      message: expect.stringMatching(/failed signature verification.*a trusted ed25519 pack signature is required/),
    });
    // Policy off: even the tampered manifest passes (desktop default).
    await expect(enforceSignaturePolicy(bytes(tampered.manifest_b64), { requireSignature: false, trustedKeys: [] })).resolves.toBeUndefined();
  });

  it('refuses trusted public keys with noncanonical Base64 whitespace', async () => {
    const valid = data.vectors.find((vec) => vec.id === 'valid-compact')!;
    const trusted = valid.trusted.map((key) => ({
      ...key,
      public_key: `${key.public_key.slice(0, 8)} ${key.public_key.slice(8)}`,
    }));
    await expect(
      verifyPackSignature(bytes(valid.manifest_b64), valid.signature, trusted),
    ).resolves.toMatchObject({ ok: false });
  });
});

describe('decodeBase64Strict', () => {
  it('decodes canonical padded Base64', () => {
    expect(hex(decodeBase64Strict('aGVsbG8='))).toBe(Buffer.from('hello').toString('hex'));
  });

  it.each(['aGVs bG8=', 'aGVs\nbG8', 'aGVsbG8-_w', 'not base64 !!!', 'aGVsbG8'])('rejects noncanonical Base64 %j', (input) => {
    expect(() => decodeBase64Strict(input)).toThrow('invalid base64');
  });
});

describe('signature value bounds', () => {
  it('accepts a valid signature at the 88-character boundary', async () => {
    const valid = data.vectors.find((vec) => vec.id === 'valid-compact')!;
    const signature = valid.signature as Record<string, unknown>;
    expect(signature['value']).toHaveLength(88);
    await expect(
      verifyPackSignature(bytes(valid.manifest_b64), signature, valid.trusted),
    ).resolves.toMatchObject({ ok: true });
  });

  it('refuses an oversized signature value before decoding', async () => {
    const valid = data.vectors.find((vec) => vec.id === 'valid-compact')!;
    const signature = {
      ...(valid.signature as Record<string, unknown>),
      value: 'A'.repeat(8_000_000),
    };
    await expect(
      verifyPackSignature(bytes(valid.manifest_b64), signature, valid.trusted),
    ).resolves.toMatchObject({
      ok: false,
      detail: 'signature value is not valid base64',
    });
  });
});
