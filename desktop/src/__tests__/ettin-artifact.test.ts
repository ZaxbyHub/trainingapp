import { describe, expect, it } from 'vitest';
import { assertRerankerDigest } from '../../main/backend/retrieval/reranker-artifact.js';

describe('Ettin artifact quarantine (#413)', () => {
  // SHA-256 from the required v0.1.0-testers.2 manifest. Do not import
  // the digest from production here: deleting that entry must fail CI.
  const rejected = '7cc81f8a4892070370db3beb67b3c25bafd002c479074a656c48da060bfd2f59';

  it('rejects the released mean-pooling scorer even with a valid integrity hash', () => {
    for (const digest of [rejected, rejected.toUpperCase()]) {
      expect(() => assertRerankerDigest(digest)).toThrow(/Ettin.*#413/);
    }
  });

  it('does not disable other exports or match only a digest prefix', () => {
    expect(() => assertRerankerDigest(rejected.slice(0, -1) + '0')).not.toThrow();
  });
});
