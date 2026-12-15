import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { validatePackManifest, verifyPackSignature, type TrustedKey } from '../pack-json.js';

const parity = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../../contracts/pack-schema-parity-vectors.json', import.meta.url)), 'utf8'),
) as {
  baseline: Record<string, unknown>;
  cases: Array<{ id: string; expected: boolean; op: 'keep' | 'set'; path?: string[]; value?: unknown }>;
  signatureVectorId: string;
  signatureValueCases: Array<{ id: string; op: 'insert-space' | 'remove-padding' | 'replace'; value?: string }>;
};

const signatures = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../../contracts/pack-signature-vectors.json', import.meta.url)), 'utf8'),
) as {
  vectors: Array<{
    id: string;
    manifest_b64: string;
    signature: { algorithm: string; key_id: string; value: string } | null;
    trusted: TrustedKey[];
    ok: boolean;
  }>;
};

function mutation(base: Record<string, unknown>, path: string[] | undefined, value: unknown): Record<string, unknown> {
  const result = structuredClone(base);
  let target: Record<string, unknown> = result;
  for (const key of path?.slice(0, -1) ?? []) target = target[key] as Record<string, unknown>;
  if (path?.length) target[path[path.length - 1] as string] = value;
  return result;
}

describe('shared pack schema and signature parity corpus', () => {
  it.each(parity.cases)('validates manifest vector $id', (vector) => {
    const value = vector.op === 'keep' ? parity.baseline : mutation(parity.baseline, vector.path, vector.value);
    expect(validatePackManifest(value).ok, vector.id).toBe(vector.expected);
  });

  it.each(parity.signatureValueCases)('rejects malformed signature Base64 $id', (caseVector) => {
    const vector = signatures.vectors.find((candidate) => candidate.id === parity.signatureVectorId);
    if (!vector || !vector.signature || !vector.ok) throw new Error('valid signature control is missing');
    const block = structuredClone(vector.signature);
    if (caseVector.op === 'insert-space') block.value = `${block.value.slice(0, 8)} ${block.value.slice(8)}`;
    else if (caseVector.op === 'remove-padding') block.value = block.value.replace(/=+$/, '');
    else block.value = caseVector.value as string;
    if (caseVector.id === 'url-safe-alphabet') {
      expect(block.value).toHaveLength(vector.signature.value.length);
      expect([...block.value].filter((char, index) => char !== vector.signature?.value[index])).toHaveLength(1);
      expect(block.value).toMatch(/[-_]/);
      expect(Buffer.from(block.value.replace(/-/g, '+').replace(/_/g, '/'), 'base64')).toEqual(
        Buffer.from(vector.signature.value, 'base64'),
      );
    }
    const result = verifyPackSignature(Buffer.from(vector.manifest_b64, 'base64'), block, vector.trusted);
    expect(result.ok, caseVector.id).toBe(false);
    if (caseVector.id === 'url-safe-alphabet') {
      expect(result.detail).toBe('signature value is not valid base64');
    }
  });
});
