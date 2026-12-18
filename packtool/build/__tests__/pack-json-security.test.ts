import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalManifestBytes, validatePackManifest, verifyPackSignature } from '../pack-json.js';

function manifest(name: string) {
  return {
    id: 'unicode-name-test',
    name,
    version: '1.0.0',
    published_at: '2026-01-01T00:00:00Z',
    source_class: 'training',
    embedding: { model_id: 'test-model', dims: 1, normalize: true },
    chunking: { strategy: 'fixed-words', size: 100, overlap: 0 },
    docs: [{ path: 'docs/intro.json', sha256: '0'.repeat(64), title: 'Intro', mime: 'application/json' }],
  };
}

describe('pack manifest and signature limits', () => {
  it('rejects unsafe integer fields even without a signature', () => {
    const tooLarge = Number.MAX_SAFE_INTEGER + 1;
    expect(validatePackManifest({ ...manifest('x'), embedding: { model_id: 'test-model', dims: tooLarge, normalize: true } }).ok).toBe(false);
    expect(validatePackManifest({ ...manifest('x'), chunking: { strategy: 'fixed-words', size: tooLarge, overlap: 0 } }).ok).toBe(false);
    expect(validatePackManifest({ ...manifest('x'), chunking: { strategy: 'fixed-words', size: 100, overlap: tooLarge } }).ok).toBe(false);
    expect(validatePackManifest({ ...manifest('x'), index: { path: 'index.sqlite', schema_version: tooLarge, sqlite_vec_version: '0.1.9' } }).ok).toBe(false);
  });

  it('refuses lossy numeric tokens and malformed byte encodings during canonicalization', () => {
    expect(() => canonicalManifestBytes(Buffer.from('{"chunking":{"size":9007199254740991}}'))).not.toThrow();
    for (const value of ['9007199254740992', '9007199254740993', '256.0', '256.00000000000001', '2.56e2', '-0.0']) {
      expect(() => canonicalManifestBytes(Buffer.from(`{"chunking":{"size":${value}}}`))).toThrow(
        /unsafe or non-integer number/,
      );
    }
    const malformed = Buffer.concat([Buffer.from('{"name":"'), Buffer.from([0xff]), Buffer.from('"}')]);
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{}')]);
    expect(() => canonicalManifestBytes(malformed)).toThrow(/not valid JSON/);
    expect(() => canonicalManifestBytes(bom)).toThrow(/not valid JSON/);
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

  it('counts manifest name Unicode code points against the 200-character limit', () => {
    expect(validatePackManifest(manifest('🎓'.repeat(101))).ok).toBe(true);
    expect(validatePackManifest(manifest('🎓'.repeat(201))).ok).toBe(false);
  });

  it('rejects oversized signatures before Base64 matching and still accepts a valid Ed25519 signature', () => {
    const manifestBytes = Buffer.from(JSON.stringify({ id: 'signature-limit-test' }), 'utf8');
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const trusted = [{
      key_id: 'test-key',
      public_key: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    }];
    const validSignature = cryptoSign(null, canonicalManifestBytes(manifestBytes), privateKey).toString('base64');
    const signature = { algorithm: 'ed25519', key_id: 'test-key', value: validSignature };

    expect(verifyPackSignature(manifestBytes, signature, trusted)).toMatchObject({ ok: true });
    const malformedTrusted = trusted.map((key) => ({
      ...key,
      public_key: `${key.public_key.slice(0, 8)} ${key.public_key.slice(8)}`,
    }));
    expect(verifyPackSignature(manifestBytes, signature, malformedTrusted).ok).toBe(false);
    expect(
      verifyPackSignature(manifestBytes, { ...signature, value: `${'A'.repeat(8_000_000)}!` }, trusted),
    ).toEqual({ ok: false, detail: 'signature value is not valid base64' });

    const numericManifest = Buffer.from('{"chunking":{"size":256}}');
    const numericSignature = cryptoSign(null, canonicalManifestBytes(numericManifest), privateKey).toString('base64');
    expect(verifyPackSignature(numericManifest, { ...signature, value: numericSignature }, trusted).ok).toBe(true);
    expect(verifyPackSignature(Buffer.from('{"chunking":{"size":256.0}}'), { ...signature, value: numericSignature }, trusted).ok).toBe(false);
  });
});
