import { createPressureMonitor } from '../../main/backend/memory/budget.js';
import { statSync } from 'node:fs';
import { describe, expect, it, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlamaEngine } from '../../main/backend/inference/llama-engine.js';
import {
  PILOT_PROFILES, SHORT_SUFFIX, checkedLookup, identifyPilot, isShortLookup, pilotAt, visibleAnswer,
} from '../../main/backend/inference/pilot-profiles.js';

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, statSync: vi.fn(actual.statSync) };
});

const state = vi.hoisted(() => ({
  metadata: {} as Record<string, unknown>, answers: [] as string[],
  wrapper: vi.fn(), prompt: vi.fn(), sessions: vi.fn(),
}));
vi.mock('node-llama-cpp', () => ({
  getLlama: async () => ({
    createGrammar: async () => 'grammar',
    loadModel: async () => ({
      fileInfo: { metadata: { general: state.metadata, tokenizer: { chat_template: 'embedded' } } },
      createContext: async () => ({ getSequence: () => ({}), dispose: async () => {} }),
      dispose: async () => {},
    }), dispose: async () => {},
  }),
  JinjaTemplateChatWrapper: class { constructor(options: unknown) { state.wrapper(options); } },
  LlamaChatSession: class {
    constructor(options: unknown) { state.sessions(options); }
    resetChatHistory() {}
    setChatHistory() {}
    async prompt(question: string, opts: {onTextChunk(t: string): void}) {
      state.prompt(question, opts);
      const answer = state.answers.shift()!;
      opts.onTextChunk(answer);
      return answer;
    }
  },
}));
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  vi.clearAllMocks();
  state.answers = [];
});
function fixture(profile: 'quality' | 'fast') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-'));
  roots.push(root);
  const model = PILOT_PROFILES[profile];
  fs.mkdirSync(path.join(root, model.id));
  fs.writeFileSync(path.join(root, model.id, 'model.gguf'), 'fixture');
  state.metadata = { architecture: model.architecture, name: model.name, file_type: 15 };
  const engine = new LlamaEngine({ modelDir: root, profile, vulkan: false,
    freeMemBytes: () => 16 * 1024 ** 3,
    models: { [profile]: path.join(root, model.id, "model.gguf"), medical: path.join(root, model.id, "model.gguf") } });
  engine.attachRetrievalSurface({
    rerankDefault: false,
    search: async () => ['First', 'Second', 'Third'].map(text =>
      ({ text, source: text, chunkId: text, similarity: 1, evidenceMode: 'hybrid' as const })),
  });
  return engine;
}

describe('desktop generator pilots (#462)', () => {
  it.each(['quality', 'fast'] as const)('uses the measured %s prompt and sampler at the session boundary', async tier => {
    const engine = fixture(tier);
    const medical = tier === 'quality' ? {session: 'study', retrieval: true} : undefined;
    if (medical) await engine.startMedical(medical.session);
    state.answers = ['Blue [2]', 'A longer explanation.', 'Blue [2]'];
    const stream: string[] = [];
    const result = await engine.query('What color?', {medical, streamCallback: chunk => stream.push(chunk)});
    expect(state.wrapper).toHaveBeenCalledWith({
      template: 'embedded', reasoning: false,
      ...(tier === 'fast' ? {additionalRenderParameters: {preserve_thinking: true}} : {}),
    });
    expect(state.prompt.mock.calls[0]![0]).toBe(
      'Answer the question using the retrieved context when relevant.\n\n[1] First\n\n[2] Second\n\n[3] Third\n\n\nQuestion: What color?' + SHORT_SUFFIX,
    );
    const sampler = state.prompt.mock.calls[0]![1];
    expect(sampler).toMatchObject({maxTokens: 64, repeatPenalty: false, budgets: {thoughtTokens: 0},
      ...(tier === 'quality' ? {temperature: 0, topK: 64, topP: 0.95, minP: 0} : {temperature: 0})});
    expect(sampler).not.toHaveProperty('responsePrefix');
    expect(result).toMatchObject({answer: 'Blue [1]', sources: ['Second'], cited: [{chunkId: 'Second'}]});
    expect(stream).toEqual(['Blue [1]']);
    if (!medical) expect(engine.modelStatus().models[tier].loadedModel).toBe(PILOT_PROFILES[tier].label);
    await engine.query('Explain this lesson.', {medical});
    expect(state.prompt.mock.calls[1]![0]).not.toContain(SHORT_SUFFIX);
    expect(state.prompt.mock.calls[1]![1].maxTokens).toBe(tier === 'quality' ? 1024 : 384);
    expect(engine.applySettingsPatch({rag_temperature: 0.6, rag_max_tokens: 300})).toEqual({ok: true});
    await engine.query('Which color?', {medical, maxTokens: 256});
    expect(state.prompt.mock.calls[2]![1]).toMatchObject({maxTokens: 300, temperature: 0.6});
    await engine.shutdown();
  });
  it('reserves pilot headroom for a renamed MedGemma override without inferring loaded identity', () => {
    const file = path.join(os.tmpdir(), 'renamed-quality.gguf');
    vi.mocked(statSync).mockReturnValueOnce({ size: PILOT_PROFILES.quality.bytes } as fs.Stats);
    const engine = new LlamaEngine({models: {quality: file}, gpuVerdict: () => null, freeMemBytes: () => 8 * 1024 ** 3});
    expect(engine.profileThresholdGb).toBe(6);
    const monitor = createPressureMonitor({pressureThresholdGb: engine.profileThresholdGb,
      pressureSustainedMs: 10, recoverySustainedMs: 60, recoveryReserveGb: () => engine.recoveryReserveGb});
    monitor.observe(5.5 * 1024 ** 3, 0);
    expect(monitor.evaluate(10).downgraded).toBe(true);
    monitor.observe(10.5 * 1024 ** 3, 11);
    expect(monitor.evaluate(75).recoveryEligible).toBe(false);
    monitor.observe(13 * 1024 ** 3, 76);
    expect(monitor.evaluate(136).recoveryEligible).toBe(true);
    expect(engine.effectiveProfile()).toBe('fast');
    expect(engine.modelStatus().models.quality.loadedModel).toBeUndefined();
  });

  it('keeps LFM Fast when an old experimental model is also present', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-'));
    roots.push(root);
    for (const id of ['lfm2-1.2b-rag', PILOT_PROFILES.fast.id]) {
      fs.mkdirSync(path.join(root, id));
      fs.writeFileSync(path.join(root, id, 'model.gguf'), 'fixture');
    }
    expect(new LlamaEngine({ modelDir: root }).modelStatus().models.fast.path).toContain('lfm2-1.2b-rag');
  });

  it('keeps an admitted quality model at 7 GiB free while respecting genuine pressure', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-'));
    roots.push(root);
    const model = {id: 'lfm2.5-2.6b', architecture: 'lfm2', name: 'LFM2.5'};
    fs.mkdirSync(path.join(root, model.id));
    fs.writeFileSync(path.join(root, model.id, 'model.gguf'), 'fixture');
    state.metadata = { architecture: model.architecture, name: model.name, file_type: 15 };
    let gb = 3;
    const engine = new LlamaEngine({modelDir: root, models: {quality: path.join(root, model.id, 'model.gguf')}, vulkan: false, gpuVerdict: () => null,
      freeMemBytes: () => gb * 1024 ** 3});
    expect(engine.effectiveProfile()).toBe('fast');
    gb = 11;
    state.answers = ['Hello'];
    await engine.query('Hello');
    gb = 7;
    expect(engine.effectiveProfile()).toBe('quality');
    gb = 3;
    expect(engine.effectiveProfile()).toBe('fast');
    await engine.shutdown();
  });

  it('constrains standalone letter-only questions and preserves contextual requests', async () => {
    const engine = fixture('quality');
    const medical = {session: 'study', retrieval: true};
    await engine.startMedical(medical.session);
    state.answers = ['B', 'See notes.', 'See notes.'];
    engine.attachRetrievalSurface({rerankDefault: false, search: async () => []});
    const q = 'Select one letter only.\nA. Red\nB. Blue\nC. Green\nD. Yellow';
    const stream: string[] = [];
    const result = await engine.query(q, {medical, streamCallback: t => stream.push(t)});
    expect(result).toMatchObject({answer: 'B', grounding: 'general', sources: []});
    expect(stream).toEqual(['B']);
    expect(state.prompt.mock.calls[0]![1]).toMatchObject({grammar: 'grammar', temperature: 0});
    engine.attachRetrievalSurface({rerankDefault: false, search: async () => [
      {text: 'First', source: 'First', chunkId: '1', similarity: 1, evidenceMode: 'hybrid' as const},
    ]});
    state.answers.push('A');
    await engine.query('According to the manual, choose.\n' + q, {medical});
    await engine.query(q, {medical, history: [{ role: 'user', content: 'Using this guide' }]});
    for (const [prompt, opts] of state.prompt.mock.calls.slice(1)) {
      expect(opts).not.toHaveProperty('grammar');
      expect(prompt).toContain('[1] First');
    }
    const grounded = await engine.query('What does SOP 12 require?\n' + q, {medical});
    expect(state.prompt.mock.calls[3]![0]).toContain('[1] First');
    expect(grounded.sources).toEqual(['First']);
    expect(state.prompt.mock.calls[3]![1]).not.toHaveProperty('grammar');
    state.answers.push('NOT FOUND');
    const missing = await engine.query('What does SOP 18 require?\n' + q, {medical});
    expect(missing).toMatchObject({answer: 'NOT FOUND', grounding: 'general', sources: []});
    expect(engine.applySettingsPatch({rag_context_truncation: 1})).toEqual({ok: true});
    const calls = state.prompt.mock.calls.length;
    expect((await engine.query(q, {medical})).answer).toBe('NOT FOUND');
    expect(state.prompt).toHaveBeenCalledTimes(calls);
    await engine.shutdown();
  });

  it('requires medical admission, skips retrieval by default and releases the model on exit', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'medical-'));
    roots.push(root);
    const model = PILOT_PROFILES.quality;
    for (const id of [model.id, 'lfm2.5-2.6b', 'lfm2-1.2b-rag']) {
      fs.mkdirSync(path.join(root, id));
      fs.writeFileSync(path.join(root, id, 'model.gguf'), 'fixture');
    }
    const engine = new LlamaEngine({modelDir: root, vulkan: false, freeMemBytes: () => 12 * 1024 ** 3});
    expect(engine.modelStatus().models.quality.path).toContain('lfm2.5-2.6b');
    const search = vi.fn(async () => []);
    engine.attachRetrievalSurface({rerankDefault: false, search});
    const medical = {session: 'test', retrieval: false};
    await expect(engine.query('Hello', {medical})).rejects.toThrow(/agreement/);
    state.metadata = { architecture: model.architecture, name: model.name, file_type: 15 };
    await engine.startMedical('test');
    state.answers = ['Hello', 'Hello'];
    await engine.query('Hello', {medical});
    expect(search).not.toHaveBeenCalled();
    expect(state.sessions.mock.calls[0]![0].systemPrompt).toContain('fictional');
    await engine.query('Hello', {medical: {...medical, retrieval: true}});
    expect(search).toHaveBeenCalledTimes(1);
    await engine.endMedical('old');
    expect(engine.residentLoadStatus().state).toBe('ready');
    await engine.endMedical('test');
    expect(engine.residentLoadStatus().state).toBe('idle');
    await expect(engine.query('Hello', {medical})).rejects.toThrow(/agreement/);
    await engine.shutdown();
  });

  it('disposes the wrong medical model and leaves ordinary GPU selection alone after a load error', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'medical-'));
    roots.push(root);
    const file = path.join(root, 'wrong.gguf');
    fs.writeFileSync(file, 'wrong');
    const dispose = vi.fn(async () => {});
    const onGpuLoadFailure = vi.fn();
    const engine = new LlamaEngine({
      models: {medical: file}, freeMemBytes: () => 16 * 1024 ** 3,
      gpuVerdict: () => ({backend: 'vulkan', ok: true, device: null, reason: 'test'}),
      onGpuLoadFailure,
      llamaFactory: vi.fn().mockResolvedValueOnce({dispose, generate: vi.fn()}).mockRejectedValue(new Error('allocation')),
    });
    await expect(engine.startMedical('one')).rejects.toMatchObject({
      name: 'ModelNotConfiguredError', message: 'Medical training requires MedGemma 2 E4B.',
    });
    expect(dispose).toHaveBeenCalledOnce();
    expect(engine.residentLoadStatus().state).toBe('idle');
    await expect(engine.startMedical('two')).rejects.toMatchObject({
      name: 'ModelNotConfiguredError', message: 'Unable to load the local medical model.',
    });
    expect(onGpuLoadFailure).not.toHaveBeenCalled();
    await engine.shutdown();
  });

  it.each([
    { free: 10, floor: 6, layers: 12 },
    { free: 12, floor: 6, layers: 12 },
    { free: 13, floor: 6, layers: 24 },
    { free: 15, floor: 6, layers: 'max' },
    { free: 14, floor: 10, layers: 12 },
  ])('bounds medical offload at $free GiB with a $floor GiB floor', async ({free, floor, layers}) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'medical-layers-'));
    roots.push(root);
    const medical = path.join(root, 'medical.gguf');
    fs.writeFileSync(medical, 'fixture');
    const llamaFactory = vi.fn().mockResolvedValue({
      pilot: 'quality', dispose: async () => {}, generate: vi.fn(),
    });
    const engine = new LlamaEngine({
      models: { medical }, vulkan: true, profileThresholdGb: floor,
      freeMemBytes: () => free * 1024 ** 3, llamaFactory,
    });
    await engine.startMedical('study');
    expect(llamaFactory.mock.calls[0]?.[0]).toMatchObject({backend: 'vulkan', gpuLayers: layers});
    expect(llamaFactory.mock.calls[0]?.[0]).not.toHaveProperty('ignoreMemorySafetyChecks');
    await engine.shutdown();
  });

  it.each(['fast', 'quality'] as const)('reclaims Vulkan %s before measuring cold MedGemma headroom', async profile => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'medical-swap-'));
    roots.push(root);
    const chat = path.join(root, 'chat.gguf');
    const medical = path.join(root, 'medical.gguf');
    for (const file of [chat, medical]) fs.writeFileSync(file, 'fixture');
    const events: string[] = [];
    let free = 8;
    const engine = new LlamaEngine({
      profile, models: { [profile]: chat, medical }, vulkan: true,
      freeMemBytes: () => free * 1024 ** 3,
      llamaFactory: async ({ modelPath, backend, gpuLayers }) => {
        expect(backend).toBe('vulkan');
        const study = modelPath === medical;
        expect(gpuLayers).toBe(study ? 12 : 'max');
        events.push(study ? 'medical' : 'chat');
        if (study) free = 7;
        return {
          ...(study ? { pilot: 'quality' as const } : {}),
          generate: async () => ({ answer: 'ok', cancelled: false }),
          dispose: async () => {
            await Promise.resolve();
            events.push(study ? 'end' : 'released');
            free = 11;
          },
        };
      },
    });
    await engine.query('Hello');
    await engine.startMedical('study');
    expect(events).toEqual(['chat', 'released', 'medical']);
    await engine.endMedical('study');
    await engine.query('Hello');
    expect(events).toEqual(['chat', 'released', 'medical', 'end', 'chat']);
    await engine.shutdown();
  });

  it.each(['low', 'revoked', 'missing'] as const)('rejects a %s medical swap and keeps Chat usable', async scenario => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-swap-'));
    roots.push(root);
    const fast = path.join(root, 'chat.gguf');
    const medical = path.join(root, 'medical.gguf');
    fs.writeFileSync(fast, 'fixture');
    if (scenario !== 'missing') fs.writeFileSync(medical, 'fixture');
    let free = 8;
    const dispose = vi.fn(async () => {
      if (scenario === 'revoked') {
        free = 12;
        engine.setProfileOverride('fast');
      }
    });
    const llamaFactory = vi.fn(async () => ({ dispose, generate: async () => ({answer: 'ok', cancelled: false}) }));
    const engine = new LlamaEngine({
      profile: 'fast', models: { fast, medical }, vulkan: false, llamaFactory,
      freeMemBytes: () => free * 1024 ** 3,
    });
    await engine.query('Hello');
    await expect(engine.startMedical('study')).rejects.toThrow(
      scenario === 'missing' ? /not installed/ : scenario === 'low' ? /Insufficient/ : /agreement/);
    expect(engine.isMedicalActive('study')).toBe(false);
    expect(llamaFactory).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledTimes(scenario === 'missing' ? 0 : 1);
    expect(engine.residentLoadStatus().state).toBe(scenario === 'missing' ? 'ready' : 'idle');
    expect((await engine.query('Hello')).answer).toBe('ok');
    await engine.shutdown();
  });

  it('invalidates a failed medical swap and reloads Chat after releasing the resident model', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swap-'));
    roots.push(root);
    const quality = path.join(root, 'chat.gguf');
    const medical = path.join(root, 'medical.gguf');
    for (const file of [quality, medical]) fs.writeFileSync(file, 'fixture');
    const dispose = vi.fn(async () => {});
    const llamaFactory = vi.fn()
      .mockResolvedValueOnce({dispose, generate: async () => ({answer: 'before', cancelled: false})})
      .mockRejectedValueOnce(new Error('allocation'))
      .mockResolvedValueOnce({dispose: async () => {}, generate: async () => ({answer: 'after', cancelled: false})});
    const engine = new LlamaEngine({
      profile: 'quality', models: {quality, medical}, vulkan: false,
      freeMemBytes: () => 16 * 1024 ** 3, llamaFactory,
    });
    expect((await engine.query('Hello')).answer).toBe('before');
    expect(engine.residentLoadStatus().state).toBe('ready');
    await expect(engine.startMedical('study')).rejects.toMatchObject({
      name: 'ModelNotConfiguredError', message: 'Unable to load the local medical model.',
    });
    expect(dispose).toHaveBeenCalledOnce();
    expect(engine.residentLoadStatus().state).toBe('idle');
    await expect(engine.query('Hello', {medical: {session: 'study', retrieval: false}})).rejects.toMatchObject({
      name: 'ModelNotConfiguredError', message: 'Open Medical Training and accept the agreement again.',
    });
    expect((await engine.query('Hello')).answer).toBe('after');
    expect(engine.residentLoadStatus().state).toBe('ready');
    await engine.shutdown();
  });

  it('recognizes the shipped LFM Quality header and suppresses its thought prefix', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-'));
    roots.push(root);
    fs.mkdirSync(path.join(root, 'lfm2.5-2.6b'));
    fs.writeFileSync(path.join(root, 'lfm2.5-2.6b', 'model.gguf'), 'fixture');
    state.metadata = {architecture: 'lfm2', name: 'Ab00687315Bc1298E9D54E9C4B611Dde9867Ccc2'};
    const engine = new LlamaEngine({profile: 'quality', modelDir: root, vulkan: false});
    state.answers = ['\n</think>\n\nBlue'];
    expect((await engine.query('What color?')).answer).toBe('Blue');
    expect(state.prompt.mock.calls[0]![1]).toMatchObject({budgets: {thoughtTokens: 0}});
    await engine.shutdown();
  });

  it('rejects MedGemma as an ordinary Quality override before prompting', async () => {
    const engine = fixture('quality');
    await expect(engine.query('Hello')).rejects.toThrow(/Medical Training session/);
    expect(state.prompt).not.toHaveBeenCalled();
    expect(engine.residentLoadStatus().state).toBe('idle');
    await engine.shutdown();
  });

  it('suppresses late medical tokens and cancels the result on session end', async () => {
    const engine = fixture('quality');
    await engine.startMedical('study');
    const streamCallback = vi.fn();
    let ended: Promise<void> | undefined;
    state.prompt.mockImplementationOnce(() => { ended = engine.endMedical('study'); });
    state.answers = ['Late response'];
    const result = await engine.query('Hello', {
      medical: {session: 'study', retrieval: false}, streamCallback,
    });
    await ended;
    expect(streamCallback).not.toHaveBeenCalled();
    expect(result).toMatchObject({cancelled: true, answer: '', sources: []});
    expect(engine.residentLoadStatus().state).toBe('idle');
    await engine.shutdown();
  });

  it('checks medical identity again on Vulkan estimate retry success', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retry-'));
    roots.push(root);
    const quality = path.join(root, 'renamed.gguf');
    fs.writeFileSync(quality, 'fixture');
    const dispose = vi.fn(async () => {});
    const generate = vi.fn();
    const llamaFactory = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('estimate'), {gpuAdmissionEstimate: true}))
      .mockResolvedValueOnce({pilot: 'quality', dispose, generate});
    const engine = new LlamaEngine({
      models: {quality}, profile: 'quality', freeMemBytes: () => 16 * 1024 ** 3,
      gpuVerdict: () => ({backend: 'vulkan', ok: true, device: null, reason: 'test'}),
      llamaFactory,
    });
    await expect(engine.query('Hello')).rejects.toThrow(/Medical Training session/);
    expect(llamaFactory).toHaveBeenCalledTimes(2);
    expect(dispose).toHaveBeenCalledOnce();
    expect(generate).not.toHaveBeenCalled();
    await engine.shutdown();
  });

  it('rejects a mismatched header before prompting', async () => {
    const engine = fixture('quality');
    state.metadata = { architecture: 'lfm2', name: 'Other' };
    await expect(engine.query('What color?')).rejects.toThrow();
    expect(state.prompt).not.toHaveBeenCalled();
    await engine.shutdown();
  });
  it('never streams an unverified short response or attaches evidence on refusal', async () => {
    const engine = fixture('fast');
    state.answers = ['Blue [9]', 'NOT FOUND', 'Not provided. Blue [1]'];
    for (let i = 0; i < 3; i++) {
      const stream: string[] = [];
      const result = await engine.query('What color?', {streamCallback: token => stream.push(token)});
      expect(stream).toEqual(['NOT FOUND']);
      expect(result).toMatchObject({answer: 'NOT FOUND', grounding: 'general', cited: [], sources: [], learn: []});
    }
    await engine.shutdown();
  });
  it('recognizes only expected identities and direct lookups', () => {
    expect(pilotAt('C:\\pilot\\voltron-1.4-mini\\model.gguf')).toBe('fast');
    expect(identifyPilot({ name: 'Voltron 1.4 Mini', architecture: 'lfm2', file_type: 15 })).toBeUndefined();
    expect(isShortLookup('What are the steps to register?')).toBe(false);
    for (const q of ['Can you help me understand photosynthesis?', 'What exercises would help me learn this material?',
      'Can you write a practice quiz on this module?', 'What is it? Why is it important?']) {
      expect(isShortLookup(q)).toBe(false);
    }
    expect(isShortLookup('What time does the practice session start?')).toBe(true);
    expect(isShortLookup('What is your name?')).toBe(false);
    expect(isShortLookup('How many hours?')).toBe(true);
    expect(visibleAnswer('</think>Answer.')).toBe('Answer.');
    expect(visibleAnswer('Answer. </think>Next.')).toBe('Answer. Next.');
    expect(visibleAnswer('<think>private.')).toBe('');
    expect(visibleAnswer('<think>hidden.</think>Result.')).toBe('Result.');
    expect(visibleAnswer('<|channel>thought\nprivate<channel|>Result.')).toBe('Result.');
    for (const text of ['[1]', 'blue', 'blue [0]', 'blue [4]', 'blue [1] [x]', 'Blue [1] I do not know.', 'Blue [1] Another line', 'I do not know. Blue [1]']) expect(checkedLookup(text, 3)).toBeNull();
    expect(checkedLookup('blue [3, 1] [1]', 3)).toEqual([1, 3]);
  });
});
