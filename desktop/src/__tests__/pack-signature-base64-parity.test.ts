import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { verifyPackSignature } from '../../main/backend/packs/pack-extract.js';

const parity = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../../../contracts/pack-schema-parity-vectors.json', import.meta.url)), 'utf8')) as {
  signatureVectorId: string;
  signatureValueCases: Array<{ id: string; op: 'insert-space' | 'remove-padding' | 'replace'; value?: string }>;
};
const signatures = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../../../contracts/pack-signature-vectors.json', import.meta.url)), 'utf8')) as {
  vectors: Array<{ id: string; manifest_b64: string; signature: { algorithm: string; key_id: string; value: string } | null; trusted: Array<{ key_id: string; public_key: string }>; ok: boolean }>;
};

describe('shared malformed signature Base64 vectors', () => {
  it.each(parity.signatureValueCases)('rejects $id', (vector) => {
    const valid = signatures.vectors.find((candidate) => candidate.id === parity.signatureVectorId);
    if (!valid?.signature || !valid.ok) throw new Error('valid signature control missing');
    let value = valid.signature.value;
    if (vector.op === 'insert-space') value = `${value.slice(0, 8)} ${value.slice(8)}`;
    else if (vector.op === 'remove-padding') value = value.replace(/=+$/, '');
    else value = vector.value as string;
    if (vector.id === 'url-safe-alphabet') {
      expect(value).toHaveLength(valid.signature.value.length);
      expect([...value].filter((char, i) => char !== valid.signature?.value[i])).toHaveLength(1);
      expect(value).toMatch(/[-_]/);
      // A URL-safe-tolerant decoder maps this back to the original valid
      // signature bytes, so rejection must come from strict alphabet parsing.
      const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
      expect(Buffer.from(normalized, 'base64')).toEqual(Buffer.from(valid.signature.value, 'base64'));
    }
    const result = verifyPackSignature(Buffer.from(valid.manifest_b64, 'base64'), { ...valid.signature, value }, valid.trusted);
    expect(result.ok).toBe(false);
    if (vector.id === 'url-safe-alphabet') expect(result.detail).toBe('signature value is not valid base64');
  });
});
