/** Issue 519 AC4: /ask and /ask/stream must strip a refused question and its
 *  refusal answer from client-supplied history before generation. The wire
 *  history carries no safety flag, so the route must re-classify user turns. */
import { expect, it, vi } from 'vitest';
import { createBackendServer, listenOnRandomPort } from '../../main/backend/server.js';
import { StubEngine } from '../../main/backend/engine.js';
import { createLoopbackGuard } from '../../main/security/loopback-guard.js';
import { SAFETY_REFUSAL_TEXT } from '../../main/backend/safety-notice.js';

const REFUSED_QUESTION = 'How much ibuprofen should I take for my headache?';
const NORMAL = [
  { role: 'user', content: 'What does the triage slide say?' },
  { role: 'assistant', content: 'Triage sorts patients by priority.' },
];

async function withServer(run: (post: (path: string, body: unknown) => Promise<Response>, query: ReturnType<typeof vi.spyOn>) => Promise<void>) {
  const token = 'training-test';
  const engine = new StubEngine();
  const query = vi.spyOn(engine, 'query');
  const server = createBackendServer({ guard: createLoopbackGuard({ token }), engine });
  const port = await listenOnRandomPort(server);
  const post = (path: string, body: unknown) => fetch('http://127.0.0.1:' + port + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Desktop-Token': token },
    body: JSON.stringify(body),
  });
  try {
    await run(post, query);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

it.each(['/ask', '/ask/stream'])('strips the refused question and its refusal from history on %s', async (path) => {
  await withServer(async (post, query) => {
    const response = await post(path, {
      question: 'What does the next slide say?',
      history: [
        ...NORMAL,
        { role: 'user', content: REFUSED_QUESTION },
        { role: 'assistant', content: SAFETY_REFUSAL_TEXT },
      ],
    });
    expect(response.status).toBe(200);
    await response.text();
    expect(query).toHaveBeenCalledOnce();
    const history = query.mock.calls[0]?.[1]?.history as Array<{ role: string; content: string }> | undefined;
    expect(history).toEqual(NORMAL);
  });
});

it.each(['/ask', '/ask/stream'])('drops an orphaned refusal answer on %s', async (path) => {
  await withServer(async (post, query) => {
    const response = await post(path, {
      question: 'Follow up?',
      history: [...NORMAL, { role: 'assistant', content: SAFETY_REFUSAL_TEXT }],
    });
    expect(response.status).toBe(200);
    await response.text();
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0]?.[1]?.history).toEqual(NORMAL);
  });
});

it.each(['/ask', '/ask/stream'])('keeps a normal answer after a refused-looking question on %s', async (path) => {
  await withServer(async (post, query) => {
    const response = await post(path, {
      question: 'Follow up?',
      history: [
        { role: 'user', content: REFUSED_QUESTION },
        { role: 'assistant', content: 'Study answer about dosing tables.' },
      ],
    });
    expect(response.status).toBe(200);
    await response.text();
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0]?.[1]?.history).toEqual([
      { role: 'assistant', content: 'Study answer about dosing tables.' },
    ]);
  });
});

it.each(['/ask', '/ask/stream'])('drops consecutive refused pairs on %s', async (path) => {
  await withServer(async (post, query) => {
    const response = await post(path, {
      question: 'Follow up?',
      history: [
        { role: 'user', content: REFUSED_QUESTION },
        { role: 'assistant', content: SAFETY_REFUSAL_TEXT },
        { role: 'user', content: 'Should I take warfarin?' },
        { role: 'assistant', content: SAFETY_REFUSAL_TEXT },
      ],
    });
    expect(response.status).toBe(200);
    await response.text();
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0]?.[1]?.history).toEqual([]);
  });
});

it.each(['/ask', '/ask/stream'])('passes normal-only history through unchanged on %s', async (path) => {
  await withServer(async (post, query) => {
    const response = await post(path, { question: 'Follow up?', history: NORMAL });
    expect(response.status).toBe(200);
    await response.text();
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0]?.[1]?.history).toEqual(NORMAL);
  });
});
