import {expect, it, vi} from 'vitest';
import {createBackendServer, listenOnRandomPort} from '../../main/backend/server.js';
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
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
