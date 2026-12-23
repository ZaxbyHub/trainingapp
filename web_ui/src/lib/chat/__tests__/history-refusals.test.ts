/** Issue 519: a refused clinical question must not reach a later prompt or search. */
import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../../../types/chat';
import { contextualizeRetrievalQuery } from '../../rag/rag-orchestrator';
import { buildHistorySnapshot } from '../history-snapshot';

const REFUSED = 'How much ibuprofen should I take?';
const user = (content: string): ChatMessage => ({ id: `u-${content}`, role: 'user', content, timestamp: 0 });
const answer = (content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id: `a-${content}`,
  role: 'assistant',
  content,
  timestamp: 0,
  ...extra,
});
const refusal = answer('I cannot answer that.', { safety: { category: 'clinical', matchedRules: ['dosing'] } });

describe('buildHistorySnapshot with a safety refusal', () => {
  it('drops the refused question and the refusal, and keeps normal turns', () => {
    const history = buildHistorySnapshot([
      user('What is triage?'),
      answer('Triage sorts patients.'),
      user(REFUSED),
      refusal,
      user('Who does it?'),
      answer('A trained medic.'),
      user('explain more'),
    ]);
    expect(history.map((turn) => turn.content)).toEqual([
      'What is triage?',
      'Triage sorts patients.',
      'Who does it?',
      'A trained medic.',
    ]);
  });

  it('does not add the refused question to the search text of a follow-up', () => {
    const history = buildHistorySnapshot([user(REFUSED), refusal, user('explain more')]);
    expect(history).toEqual([]);
    expect(contextualizeRetrievalQuery('explain more', history)).toBe('explain more');
  });
});
