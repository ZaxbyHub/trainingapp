// Offline, opt-in real-weight check after npm run compile. Public toy pairs
// exercise the actual JS tokenizer, shared worker, q8 graph and sigmoid.
import assert from 'node:assert/strict';
import path from 'node:path';
import { WorkerReranker } from '../dist/main/backend/retrieval/reranker.js';

const [candidate, embedder, rejected] = process.argv.slice(2);
if (!candidate || !embedder) {
  throw new Error('Usage: node scripts/check-ettin.mjs CANDIDATE_DIR BGE_DIR [REJECTED_DIR]');
}
// Independent encoder + trained modules (float32 projection and norm).
// Allow small runtime differences in dynamic activation quantization.
const examples = [
  ['What is a panda?', 'A giant panda is a bear native to China.', 'The sky is blue.', 0.99976, 0.33031],
  ['How long is the training course?', 'Training takes 3 hours.', 'Cycling is a good way to exercise.', 0.99776, 0.15996],
];
function worker(modelDir) {
  return new WorkerReranker({
    modelDir: path.resolve(modelDir),
    embedModelDir: path.resolve(embedder),
    env: { TRAININGAPP_DESKTOP_EMBED_THREADS: '4' },
  });
}
async function embedding(runner) {
  const [v] = await runner.embed(['A short document for testing search.']);
  assert.equal(v.length, 384);
  assert.ok(v.every(Number.isFinite) && v.some(x => x !== 0));
  return v;
}
if (rejected) {
  const runner = worker(rejected);
  try {
    const before = await embedding(runner);
    await assert.rejects(runner.score('test', ['candidate']), /Rejected defective Ettin/);
    assert.deepEqual(await embedding(runner), before);
    console.log('Rejected old graph and retained working embeddings.');
  } finally {
    await runner.dispose();
  }
}

const runner = worker(candidate);
try {
  for (const [query, good, bad, positiveRef, negativeRef] of examples) {
    const [positive] = await runner.score(query, [good]);
    const [negative] = await runner.score(query, [bad]);
    assert.ok(positive > negative);
    for (const n of [8, 30]) {
      const docs = Array(n).fill(bad);
      const index = n === 8 ? 0 : n - 1;
      docs[index] = good;
      const scores = await runner.score(query, docs);
      assert.equal(scores.length, n);
      assert.ok(scores.every(v => Number.isFinite(v) && v >= 0 && v <= 1));
      assert.ok(scores.every((v, i) => i === index || scores[index] > v));
      assert.ok(scores.every((v, i) => Math.abs(v - (i === index ? positiveRef : negativeRef)) < 0.05),
        'Batched sigmoid scores differ from trained reference');
    }
  }
  await embedding(runner);
  console.log('Candidate ranked both positives first in batches of 1, 8 and 30. Embedding passed.');
} finally {
  await runner.dispose();
}
