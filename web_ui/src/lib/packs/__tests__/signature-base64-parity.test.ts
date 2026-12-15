import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { verifyPackSignature } from '../pack-verify';

const parity = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), '..', 'contracts', 'pack-schema-parity-vectors.json'), 'utf8')) as {
  signatureVectorId: string;
  signatureValueCases: Array<{ id: string; op: 'insert-space' | 'remove-padding' | 'replace'; value?: string }>;
};
const signatures = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), '..', 'contracts', 'pack-signature-vectors.json'), 'utf8')) as {
  vectors: Array<{ id: string; manifest_b64: string; signature: { algorithm: string; key_id: string; value: string } | null; trusted: Array<{ key_id: string; public_key: string }>; ok: boolean }>;
};

const bytes = (value: string): Uint8Array => Uint8Array.from(atob(value), (char) => char.charCodeAt(0));

describe('shared malformed signature Base64 vectors', () => {
  it.each(parity.signatureValueCases)('rejects $id', async (vector) => {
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
      // Normalizing the URL-safe glyph restores the known valid signature,
      // proving a lenient decoder would reach the cryptographic check.
      const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
      expect(bytes(normalized)).toEqual(bytes(valid.signature.value));
    }
    const result = await verifyPackSignature(bytes(valid.manifest_b64), { ...valid.signature, value }, valid.trusted);
    expect(result.ok).toBe(false);
    if (vector.id === 'url-safe-alphabet') expect(result.detail).toBe('signature value is not valid base64');
  });
});
