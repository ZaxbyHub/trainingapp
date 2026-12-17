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
    loadModel: async () => ({
      fileInfo: { metadata: { general: state.metadata, tokenizer: { chat_template: 'embedded' } } },
      createContext: async () => ({ getSequence: () => ({}), dispose: () => {} }),
      dispose: () => {},
    }), dispose: async () => {},
  }),
  JinjaTemplateChatWrapper: class { constructor(options: unknown) { state.wrapper(options); } },
  LlamaChatSession: class {
    constructor(options: unknown) { state.sessions(options); }
    resetChatHistory() {}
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
  const engine = new LlamaEngine({ modelDir: root, profile, vulkan: false });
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
    state.answers = ['Blue [2]', 'A longer explanation.', 'Blue [2]'];
    const stream: string[] = [];
    const result = await engine.query('What color?', {streamCallback: chunk => stream.push(chunk)});
    expect(state.wrapper).toHaveBeenCalledWith({
      template: 'embedded', reasoning: false,
      ...(tier === 'fast' ? {additionalRenderParameters: {preserve_thinking: true}} : {}),
    });
    expect(state.prompt.mock.calls[0]![0]).toBe(
      'Answer the question using the retrieved context when relevant.\n\n[1] First\n\n[2] Second\n\n[3] Third\n\n\nQuestion: What color?' + SHORT_SUFFIX,
    );
    const sampler = state.prompt.mock.calls[0]![1];
    expect(sampler).toMatchObject({maxTokens: 64, repeatPenalty: false, budgets: {thoughtTokens: 0},
      ...(tier === 'quality' ? {temperature: 1, topK: 64, topP: 0.95, minP: 0} : {temperature: 0})});
    expect(sampler).not.toHaveProperty('responsePrefix');
    expect(result).toMatchObject({answer: 'Blue [1]', sources: ['Second'], cited: [{chunkId: 'Second'}]});
    expect(stream).toEqual(['Blue [1]']);
    expect(engine.modelStatus().models[tier].loadedModel).toBe(PILOT_PROFILES[tier].label);
    await engine.query('Explain this lesson.');
    expect(state.prompt.mock.calls[1]![0]).not.toContain(SHORT_SUFFIX);
    expect(state.prompt.mock.calls[1]![1].maxTokens).toBe(tier === 'quality' ? 1024 : 384);
    expect(engine.applySettingsPatch({rag_temperature: 0.6, rag_max_tokens: 300})).toEqual({ok: true});
    await engine.query('Which color?', {maxTokens: 256});
    expect(state.prompt.mock.calls[2]![1]).toMatchObject({maxTokens: 300, temperature: 0.6});
    await engine.shutdown();
  });
  it('reserves pilot headroom for a renamed MedGemma override without inferring loaded identity', () => {
    const file = path.join(os.tmpdir(), 'renamed-quality.gguf');
    vi.mocked(statSync).mockReturnValueOnce({ size: PILOT_PROFILES.quality.bytes } as fs.Stats);
    const engine = new LlamaEngine({models: {quality: file}, gpuVerdict: () => null, freeMemBytes: () => 8 * 1024 ** 3});
    expect(engine.profileThresholdGb).toBe(10);
    expect(engine.effectiveProfile()).toBe('fast');
    expect(engine.modelStatus().models.quality.loadedModel).toBeUndefined();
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
