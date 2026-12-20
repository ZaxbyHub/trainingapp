// Installed, offline Windows QA only. Keep this separate from fixture CI.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const ids = { fast: 'lfm2-1.2b-rag', quality: 'lfm2.5-2.6b', medical: 'medgemma-2-e4b-it' };
const bge = 'bge-small-en-v1.5';
const pack = 'bundled-min';

// Approved internal three-model set. A manifest generated after swapping
// files would still self-verify, so pin the independent identities too.
export const weights = {
  fast: '5e4d123cd76dd38a1b55f86a5e1f5fa579e452ff89fa636709edbecd3513db0a',
  quality: '02a8b7e17487d326e46d68ce0ba24211e1b80a14c4cd0597fa73c1cd697f52ed',
  medical: 'dd1faa93f7ad4c163101340870d38a33d16d1006701290d96fc515fe5341da6f',
  embedding: '828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35',
};

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// Deterministic digest of a directory tree (sorted relative paths + each file's
// sha256). The native llama.cpp backends are unpacked to app.asar.unpacked by
// electron-builder.yml, so their .node/DLL bytes live outside app.asar; digesting
// the tree pins them too. A missing tree hashes as empty, never throws.
async function digestTree(dir) {
  const entries = [];
  const walk = async (rel) => {
    const abs = path.join(dir, rel);
    const st = await fs.promises.stat(abs);
    if (st.isDirectory()) {
      for (const name of await fs.promises.readdir(abs)) await walk(path.join(rel, name));
    } else {
      entries.push([rel, await digest(abs)]);
    }
  };
  if (fs.existsSync(dir)) await walk('');
  entries.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return createHash('sha256').update(entries.map(([p, h]) => p + ':' + h).join('\n')).digest('hex');
}

// Pin the executable, packaged code, resource manifest and the unpacked native
// engine from the *build* independently of the installation. Never accept a path
// override as proof.
export async function fingerprint(exe) {
  const resources = path.join(path.dirname(exe), 'resources');
  const engine = path.join(resources, 'app.asar.unpacked', 'node_modules', '@node-llama-cpp');
  const [exeHash, asarHash, manifestHash, htmlHash, engineHash] = await Promise.all([
    digest(exe),
    digest(path.join(resources, 'app.asar')),
    digest(path.join(resources, 'manifest.json')),
    digest(path.join(resources, 'web_ui/index.html')),
    digestTree(engine),
  ]);
  return createHash('sha256').update([exeHash, asarHash, manifestHash, htmlHash, engineHash].join(':')).digest('hex');
}

// The app selects the first entry for each group and first required
// model.gguf. Reject ambiguity before associating a digest with a role.
export function selectedWeight(manifest, group, id, file) {
  const entries = manifest.models.filter(m => m.group === group);
  assert.equal(entries.length, 1, 'Expected one ' + group + ' model');
  assert.equal(entries[0].id, id);
  const suffix = group === 'embedding' ? 'model.onnx' : 'model.gguf';
  const matches = entries[0].files.filter(f => f.required !== false && f.path.endsWith(suffix));
  assert.equal(matches.length, 1, 'Expected one ' + group + ' weight');
  assert.equal(matches[0].path, file);
  return matches[0];
}

export async function inspectBuild(exe, expected) {
  assert.match(expected ?? '', /^[a-f0-9]{64}$/, 'Supply TRAININGAPP_SMOKE_BUILD_SHA256 from the unpacked build');
  const build = await fingerprint(exe);
  assert.equal(build, expected, 'Unexpected installed build');
  const root = path.join(path.dirname(exe), 'resources');
  const read = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  const manifest = read('manifest.json');
  const models = {};
  for (const [role, id] of Object.entries({ ...ids, embedding: bge })) {
    const group = role === 'embedding' ? role : 'llm-' + role;
    const name = role === 'embedding' ? 'onnx/model.onnx' : 'model.gguf';
    const file = ['models', group, id, name].join('/');
    const entry = selectedWeight(manifest, group, id, file);
    assert.ok(entry?.required && entry.sizeBytes > 1_000_000, 'Missing real weight for ' + id);
    const sha256 = await digest(path.join(root, file));
    assert.equal(sha256, entry.sha256, 'Wrong weight for ' + id);
    assert.equal(sha256, weights[role], 'Unapproved weight for ' + role);
    models[role] = { id, sha256 };
  }
  const index = read('packs/bundled-docs/bundled-min-1.0.0/pack.json');
  assert.equal(index.id, pack);
  assert.equal(index.embedding.model_id, bge);
  return { build, models };
}

export function checkIndex({ active, index, configured, vectors }) {
  assert.equal(active, pack, 'Starter pack not active');
  assert.equal(index, bge, 'Wrong active embedding space');
  assert.equal(vectors, index, 'Reported vectors disagree with the active index');
  assert.equal(configured, index, 'Configured embedder does not match the active index');
}

export function validateReceipt(result, expected, fromQuality = false) {
  assert.match(expected.build, /^[a-f0-9]{64}$/);
  assert.equal(result.build, expected.build);
  for (const [role, id] of Object.entries({ ...ids, embedding: bge })) {
    assert.deepEqual(result.models[role], { id, sha256: weights[role] });
  }
  assert.deepEqual(result.models, expected.models);
  checkIndex(result);
  assert.equal(result.relaunched, true);
  assert.ok(!result.blocked, 'Medical admission was blocked');
  assert.equal(result.ended, true);
  assert.ok(Array.isArray(result.attempts) && ['accepted', 'memory guard,accepted'].includes(result.attempts.join(',')));
  assert.equal(result.turns.length, 4);
  const order = fromQuality ? ['quality', 'medical', 'medical', 'fast'] : ['fast', 'medical', 'medical', 'quality'];
  for (const [i, role] of order.entries()) {
    const turn = result.turns[i];
    assert.equal(turn.engine, 'llama.cpp');
    assert.equal(turn.state, 'ready');
    assert.equal(turn.profile, role === 'medical' ? 'quality' : role);
    assert.equal(turn.model, ids[role]);
    assert.equal(turn.abstained, false, 'Abstention cannot prove inference');
    assert.ok(turn.characters > 0 && turn.inferenceMs > 0, 'No measured generation for ' + role);
    if (i === 1) assert.ok(turn.context === 0 && turn.sources === 0, 'Medical search was not off');
    if (i === 2) assert.ok(turn.context > 0 && turn.sources > 0, 'Medical search did not retrieve evidence');
  }
}

// Serialized into the packaged renderer by both launch drivers. No token,
// session identifier, raw text or absolute model path leaves this function.
export async function exerciseModels({ cpu, vulkan, fromQuality = false }) {
  if (location.protocol !== 'app:') throw Error('Packaged renderer required');
  const { url } = await window.desktopApi.getBackendInfo();
  if (new URL(url).hostname !== '127.0.0.1') throw Error('Local backend required');
  const headers = { 'X-Desktop-Token': await window.desktopApi.getAuthToken(), 'Content-Type': 'application/json' };
  async function request(route, body, expected = 200) {
    const response = await fetch(url + route, {
      method: !body ? 'GET' : route === '/settings' ? 'PUT' : 'POST',
      headers, body: JSON.stringify(body), signal: AbortSignal.timeout(100_000),
    });
    if (response.status !== expected) {
      const reason = response.status === 503 && route === '/medical/session'
        && (await response.json()).detail?.startsWith('Insufficient') ? ' (memory guard)' : '';
      throw Error(route + ' returned ' + response.status + reason);
    }
    return response;
  }
  const get = async route => (await request(route)).json();
  const status = async () => {
    const current = await get('/status/models');
    if (current.engine !== 'llama.cpp') throw Error('Local llama.cpp required');
    return current;
  };
  await status();
  const active = (await get('/packs')).packs.find(p => p.pack_id === 'bundled-min' && p.active)?.pack_id;
  const { configured_embedding_model: configured, embedding_model: vectors } = await get('/stats');
  const turns = [];
  async function record(done, text, medical) {
    const { engine, resident, models, gpu } = await status();
    if (vulkan && gpu?.backend !== 'vulkan') throw Error('Vulkan selection was not honored');
    if (cpu && gpu?.backend !== 'cpu') throw Error('CPU selection was not honored');
    if (done.safety || done.cancelled || done.error) throw Error('Incomplete generation');
    // Medical shares the Quality resident slot. Admission itself verifies the
    // MedGemma pilot in startMedical. Only count a successful session stream.
    const loaded = models[resident.profile];
    if (!medical && (!loaded?.present || loaded.loadedModel)) throw Error('Unexpected Chat model');
    const model = medical ? 'medgemma-2-e4b-it' : loaded.path.split(/[\\/]/).at(-2);
    const { snapshot, downgrade } = await get('/telemetry/memory');
    turns.push({ systemFreeMb: snapshot.systemFreeMb, downgraded: downgrade.downgraded, engine, backend: gpu?.backend, model, profile: resident.profile, state: resident.state,
      abstained: text.trim() === 'NOT FOUND', characters: text.trim().length, inferenceMs: done.inference_time * 1000,
      context: done.context_length, sources: done.sources.length });
  }
  async function chat(profile) {
    await request('/settings', { 'inference.profile': profile, ...(cpu || vulkan ? { 'inference.vulkan': vulkan } : {}) });
    const answer = await (await request('/ask', { question: 'Write only the name of the capital of France.' })).json();
    await record(answer, answer.answer, false);
  }
  await chat(fromQuality ? 'quality' : 'fast');
  await request('/medical/session', { action: 'start', agreed: false }, 403);
  const attempts = [];
  let session;
  for (let i = 0; i < 2; i++) {
    try {
      ({ session } = await (await request('/medical/session', { action: 'start', agreed: true })).json());
      attempts.push('accepted');
      break;
    } catch (err) {
      if (!err.message.endsWith('(memory guard)')) throw err;
      attempts.push('memory guard');
      if (i === 1) return { active, configured, vectors, turns, attempts, blocked: 'medical memory guard' };
      await new Promise(resolve => setTimeout(resolve, 8000));
    }
  }
  const question = 'Frequently asked questions for the bundled minimum fixture. How many documents are in this pack?';
  for (const options of [{}, { retrieval: true }]) {
    const response = await request('/medical/stream', { session, question, ...options });
    const events = (await response.text()).split('\n').filter(l => l.startsWith('data:')).map(l => JSON.parse(l.slice(5)));
    if (!events.at(-1)?.done) throw Error('Missing terminal medical event');
    await record(events.at(-1), events.map(e => e.token ?? '').join(''), true);
  }
  const { ended } = await (await request('/medical/session', { action: 'end', session })).json();
  await request('/medical/stream', { question, session }, 403);
  await chat(fromQuality ? 'fast' : 'quality');
  return { active, configured, vectors, turns, ended, attempts };
}
