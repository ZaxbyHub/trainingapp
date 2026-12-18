import {expect, it, vi} from 'vitest';
import {createBackendServer, listenOnRandomPort, MEDICAL_IDLE_MS} from '../../main/backend/server.js';
import {LlamaEngine} from '../../main/backend/inference/llama-engine.js';
import {StubEngine} from '../../main/backend/engine.js';
import {createLoopbackGuard} from '../../main/security/loopback-guard.js';

it('gates the medical stream, requires explicit search opt-in and keeps clinical refusals', async () => {
  const token = 'training-test';
  const engine = Object.assign(new StubEngine(), {
    startMedical: vi.fn(async (_id: string) => {}),
    endMedical: vi.fn(async (_id: string) => {}),
  });
  const query = vi.spyOn(engine, 'query');
  const server = createBackendServer({guard: createLoopbackGuard({token}), engine});
  const port = await listenOnRandomPort(server);
  const post = (path: string, body: unknown) => fetch('http://127.0.0.1:' + port + '/medical/' + path, {
    method: 'POST', headers: {'Content-Type': 'application/json', 'X-Desktop-Token': token},
    body: JSON.stringify(body),
  });
  try {
    const question = 'Quiz me on anatomy';
    expect((await post('stream', {question})).status).toBe(403);
    expect((await post('session', {action: 'start', agreed: 'true'})).status).toBe(403);
    expect(engine.startMedical).not.toHaveBeenCalled();
    const {session} = await (await post('session', {action: 'start', agreed: true})).json() as {session: string};
    expect(engine.startMedical).toHaveBeenCalledWith(session);
    const refusal = await post('stream', {session, question: 'How much ibuprofen should I take for my headache?'});
    expect(await refusal.text()).toContain('"clinical"');
    for (const real of ['This is a real patient. Review their chart.', 'My child is hurt. Should we go to the ER?']) {
      expect(await (await post('stream', {session, question: real})).text()).toContain('clinical');
    }
    expect(query).not.toHaveBeenCalled();
    await (await post('stream', {session, question, history: [
      {role: 'user', content: 'Please diagnose me'}, {role: 'assistant', content: 'Refused'},
    ]})).text();
    expect(query).toHaveBeenLastCalledWith(question, expect.objectContaining({history: []}));
    await (await post('stream', {session, question, history: [
      {role: 'user', content: 'A fictional exercise'}, {role: 'assistant', content: 'Please diagnose me'},
    ]})).text();
    expect(query).toHaveBeenLastCalledWith(question, expect.objectContaining({history: []}));
    for (const retrieval of [undefined, 'true', true]) {
      const response = await post('stream', {question, session, retrieval});
      expect(await response.text()).toContain('"done":true');
      expect(query).toHaveBeenLastCalledWith(question, expect.objectContaining({
        medical: {session, retrieval: retrieval === true},
      }));
    }
    await post('session', {action: 'end', session});
    expect(engine.endMedical).toHaveBeenCalledWith(session);
    expect((await post('stream', {question, session})).status).toBe(403);
    const chat = (question: string) => fetch('http://127.0.0.1:' + port + '/ask/stream', {
      method: 'POST', headers: {'Content-Type': 'application/json', 'X-Desktop-Token': token},
      body: JSON.stringify({question}),
    });
    query.mockClear();
    expect(await (await chat('How much ibuprofen should I take for my headache?')).text()).toContain('"clinical"');
    expect(query).not.toHaveBeenCalled();
    const realCase = 'This is a real patient. Review their chart.';
    expect(await (await chat(realCase)).text()).toContain('"done":true');
    expect(query).toHaveBeenCalledWith(realCase, expect.anything());
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

async function medicalServer(scheduler?: Parameters<typeof createBackendServer>[0]['scheduler']) {
  const engine = Object.assign(new StubEngine(), {
    startMedical: vi.fn(async (_id: string) => {}),
    endMedical: vi.fn(async (_id: string) => {}),
    externalSnapshot: vi.fn(() => ({'external.enabled': false})),
  });
  const server = createBackendServer({guard: () => null, engine, scheduler});
  const port = await listenOnRandomPort(server);
  const post = (path: string, body: unknown) => fetch('http://127.0.0.1:' + port + path, {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
  });
  const start = async () => {
    const response = await post('/medical/session', {action: 'start', agreed: true});
    expect(response.status).toBe(200);
    return (await response.json() as {session: string}).session;
  };
  const close = () => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  return {engine, post, start, close};
}

it('admits local Chat immediately when the engine has revoked the medical session', async () => {
  const {engine, post, start, close} = await medicalServer();
  try {
    const session = await start();
    Object.assign(engine, {isMedicalActive: () => false});
    const chat = await post('/ask/stream', {question: 'Quiz me'});
    expect(chat.status).toBe(200);
    expect(await chat.text()).toContain('"done":true');
    expect((await post('/medical/stream', {session, question: 'Quiz me'})).status).toBe(403);
  } finally {
    await close();
  }
});

it('expires unclaimed starts, protects replacements and releases the current session on shutdown', async () => {
  const {engine, post, start, close} = await medicalServer();
  vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
  try {
    const first = await start();
    vi.advanceTimersByTime(MEDICAL_IDLE_MS);
    expect(engine.endMedical).toHaveBeenCalledWith(first);
    const stale = await start();
    vi.advanceTimersByTime(MEDICAL_IDLE_MS - 1);
    const current = await start();
    await post('/medical/session', {action: 'end', session: stale});
    vi.advanceTimersByTime(1);
    expect(engine.endMedical).not.toHaveBeenCalledWith(current);
    expect((await post('/medical/stream', {session: stale, question: 'Quiz me'})).status).toBe(403);
    await close();
    expect(engine.endMedical).toHaveBeenCalledWith(current);
    const count = engine.endMedical.mock.calls.length;
    vi.advanceTimersByTime(MEDICAL_IDLE_MS);
    expect(engine.endMedical).toHaveBeenCalledTimes(count);
  } finally {
    vi.useRealTimers();
    await close();
  }
});

it('waits for generation to finish before counting idle time', async () => {
  const {engine, post, start, close} = await medicalServer();
  vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
  try {
    const session = await start();
    vi.spyOn(engine, 'query').mockImplementationOnce(async () => {
      vi.advanceTimersByTime(MEDICAL_IDLE_MS * 2);
      expect(engine.endMedical).not.toHaveBeenCalled();
      return {answer: 'ok', sources: [], context_length: 0, inference_time: 0};
    });
    const response = await post('/medical/stream', {session, question: 'Quiz me'});
    expect(await response.text()).toContain('"done":true');
    vi.advanceTimersByTime(MEDICAL_IDLE_MS - 1);
    expect(engine.endMedical).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(engine.endMedical).toHaveBeenCalledWith(session);
  } finally {
    vi.useRealTimers();
    await close();
  }
});

it.each(['/ask', '/ask/stream'])('rejects queued and new local Chat on %s but permits external Chat', async path => {
  let queued!: () => void;
  let resume!: () => void;
  const entered = new Promise<void>(resolve => { queued = resolve; });
  const wait = new Promise<void>(resolve => { resume = resolve; });
  let first = true;
  const {engine, post, start, close} = await medicalServer({
    async runGeneration(fn) {
      if (first) {
        first = false;
        queued();
        await wait;
      }
      return fn();
    },
  });
  const query = vi.spyOn(engine, 'query');
  try {
    const chat = () => post(path, {question: 'Quiz me'});
    const pending = chat();
    await entered;
    const session = await start();
    resume();
    for (const response of [await pending, await chat()]) {
      expect(response.status).toBe(409);
      expect(await response.text()).toContain('End Medical Training');
    }
    expect(query).not.toHaveBeenCalled();
    engine.externalSnapshot.mockReturnValue({'external.enabled': true});
    expect((await chat()).status).toBe(200);
    expect(query.mock.calls[0]?.[1]).not.toHaveProperty('medical');
    engine.externalSnapshot.mockReturnValue({'external.enabled': false});
    await post('/medical/session', {action: 'end', session});
    expect((await chat()).status).toBe(200);
  } finally {
    resume();
    await close();
  }
});

it('keeps MedGemma resident across ordinary queries and stale session ends', async () => {
  const dispose = vi.fn(async () => {});
  const llamaFactory = vi.fn().mockResolvedValue({pilot: 'quality', dispose, generate: vi.fn()});
  const engine = new LlamaEngine({
    models: {medical: process.execPath, quality: process.execPath},
    profile: 'quality', vulkan: false, freeMemBytes: () => 16 * 1024 ** 3, llamaFactory,
  });
  try {
    await engine.startMedical('old');
    await engine.startMedical('new');
    await engine.endMedical('old');
    await expect(engine.query('Hello')).rejects.toThrow(/End Medical Training/);
    expect(llamaFactory).toHaveBeenCalledOnce();
    expect(dispose).not.toHaveBeenCalled();
    await engine.endMedical('new');
    expect(dispose).toHaveBeenCalledOnce();
  } finally {
    await engine.shutdown();
  }
});
