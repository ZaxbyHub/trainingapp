import { expect, it } from 'vitest';
import { weights, validateReceipt, selectedWeight } from '../../scripts/real-assets-smoke.mjs';

const expected = {
  build: 'a'.repeat(64),
  models: {
    fast: { id: 'lfm2-1.2b-rag', sha256: weights.fast },
    quality: { id: 'lfm2.5-2.6b', sha256: weights.quality },
    medical: { id: 'medgemma-2-e4b-it', sha256: weights.medical },
    embedding: { id: 'bge-small-en-v1.5', sha256: weights.embedding },
  },
};
const valid = {
  ...expected, configured: 'bge-small-en-v1.5', vectors: 'bge-small-en-v1.5',
  active: 'bundled-min', index: 'bge-small-en-v1.5', ended: true, relaunched: true, attempts: ['accepted'],
  turns: (['fast', 'medical', 'medical', 'quality'] as const).map((role, i) => ({
    engine: 'llama.cpp', state: 'ready', model: expected.models[role].id,
    profile: role === 'fast' ? 'fast' : 'quality', abstained: false, characters: 5, inferenceMs: 420,
    context: i === 2 ? 60 : 0, sources: i === 2 ? 1 : 0,
  })),
};

it('requires the complete installed sequence', () => validateReceipt(valid, expected));

it('requires the reverse swap to start in Quality and restore Fast', () => {
  const reverse = structuredClone(valid);
  reverse.turns.reverse();
  reverse.turns[1]!.context = 0;
  reverse.turns[1]!.sources = 0;
  reverse.turns[2]!.context = 60;
  reverse.turns[2]!.sources = 1;
  validateReceipt(reverse, expected, true);
  expect(() => validateReceipt(valid, expected, true)).toThrow();
});

const negatives: Record<string, (r: typeof valid) => void> = {
  stale: r => { r.build = 'b'.repeat(64); },
  missing: r => { r.turns.pop(); },
  swapped: r => { r.turns[0]!.model = expected.models.quality.id; },
  digest: r => { r.models.medical.sha256 = weights.fast; },
  external: r => { r.turns[0]!.engine = 'external'; },
  abstention: r => { Object.assign(r.turns[0]!, { abstained: true, characters: 9, inferenceMs: 12 }); },
  simulated: r => { r.turns[1]!.inferenceMs = 0; },
  empty: r => { r.turns[2]!.characters = 0; },
  inactive: r => { r.active = ''; },
  embedder: r => { r.configured = 'hash'; },
  vectors: r => { r.vectors = 'hash'; },
  hash: r => { r.index = 'hash'; },
  unloaded: r => { r.turns[3]!.state = 'idle'; },
  defaultSearch: r => { r.turns[1]!.context = 70; },
  noEvidence: r => { r.turns[2]!.sources = 0; },
  noAdmission: r => { r.attempts = ['memory guard']; },
  session: r => { r.ended = false; },
  relaunch: r => { r.relaunched = false; },
};
it.each(Object.entries(negatives))('rejects %s', (_, mutate) => {
  const receipt = structuredClone(valid);
  mutate(receipt);
  expect(() => validateReceipt(receipt, expected)).toThrow();
});

it.each(['embedding', 'llm-medical'])('rejects ambiguous %s entries and files', group => {
  const id = group === 'embedding' ? 'bge-small-en-v1.5' : 'medgemma-2-e4b-it';
  const suffix = group === 'embedding' ? 'onnx/model.onnx' : 'model.gguf';
  const file = ['models', group, id, suffix].join('/');
  const entry = { group, id, files: [{ path: file, required: true }] };
  const read = (models: typeof entry[]) => selectedWeight({ models }, group, id, file);
  expect(read([entry])).toEqual(entry.files[0]);
  expect(() => read([{ ...entry, id: 'other' }, entry])).toThrow();
  expect(() => read([{ ...entry, files: [{ path: 'other/' + suffix, required: true }, ...entry.files] }])).toThrow();
});
