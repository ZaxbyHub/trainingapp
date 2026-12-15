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
    expect(
      verifyPackSignature(manifestBytes, { ...signature, value: `${'A'.repeat(8_000_000)}!` }, trusted),
    ).toEqual({ ok: false, detail: 'signature value is not valid base64' });
  });
});
