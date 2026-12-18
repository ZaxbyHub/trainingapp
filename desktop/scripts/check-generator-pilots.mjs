// Run after npm run compile with an offline model root. No private data.
import assert from 'node:assert/strict';
import { LlamaEngine } from '../dist/main/backend/inference/llama-engine.js';
import { PILOT_PROFILES } from '../dist/main/backend/inference/pilot-profiles.js';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';

const [, , modelDir, device = 'cpu'] = process.argv;
if (!modelDir || !['cpu', 'vulkan'].includes(device)) throw Error('Supply MODEL_ROOT [cpu|vulkan]');
// Only the dedicated MedGemma workflow ships as an optional pilot.
{
  const profile = 'quality';
  const policy = PILOT_PROFILES.quality;
  const hash = createHash('sha256');
  for await (const part of createReadStream(join(modelDir, policy.id, 'model.gguf'))) hash.update(part);
  assert.equal(hash.digest('hex'), policy.sha256);
  const engine = new LlamaEngine({ modelDir, profile, vulkan: device === 'vulkan' });
  const medical = { session: 'smoke-test', retrieval: true };
  engine.attachRetrievalSurface({
    floorActive: true, rerankDefault: false,
    search: async () => ['The practice room is blue.', 'The workshop starts at 09:30.', 'Lunch lasts 45 minutes.']
      .map((text, i) => ({ text, chunkId: String(i), source: 'sample-' + i, similarity: 1, evidenceMode: 'hybrid' })),
  });
  try {
    await engine.startMedical(medical.session);
    let stream = '';
    const result = await engine.query('What time does the workshop start?', { medical, streamCallback: t => { stream += t; } });
    console.log(policy.label, device, result.answer, result.sources);
    assert.equal(stream, result.answer);
    assert.match(result.answer, /09:30|9:30/);
    assert.deepEqual(result.sources, ['sample-1']);
    assert.equal(result.grounding, 'grounded');
    const missing = await engine.query('What is the phone number of the instructor?', {
      medical, history: [{role: 'user', content: 'What time does the workshop start?'},
        {role: 'assistant', content: result.answer}],
    });
    assert.equal(missing.answer, 'NOT FOUND');
    assert.deepEqual(missing.sources, []);
    const quiz = await engine.query('Which number is even?\nA. 1\nB. 2\nC. 3\nD. 5\nReply with exactly one letter.', {medical: {...medical, retrieval: false}});
    assert.equal(quiz.answer, 'B');
    assert.deepEqual(quiz.sources, []);
  } finally {
    await engine.shutdown();
  }
}
