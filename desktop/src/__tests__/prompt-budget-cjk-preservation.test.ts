import { describe, expect, it } from 'vitest';
import { CONTEXT_SIZE, countRowsWithinBudget, estimateTokens, groundedContextBudgetChars } from '../../main/backend/inference/prompt-budget.js';

describe('question-tail preservation (#413)', () => {
  it.each(['漢', '한', 'あ', '𠀋'])('charges dense %s rows before admitting them', (glyph) => {
    const input = {
      answerTokens: 1024, systemPrompt: 'System', groundedInstruction: 'Use evidence',
      question: 'Where do I go?', cappedHistoryText: '項'.repeat(900), truncationChars: 32000,
    };
    const budget = groundedContextBudgetChars(input);
    const rows = [glyph.repeat(2200), glyph.repeat(6000), 'small'];
    const n = countRowsWithinBudget(rows, budget);
    expect(n).toBe(1);
    const rendered = [input.systemPrompt, input.cappedHistoryText, input.groundedInstruction,
      '[1] ' + rows[0], 'Question: ' + input.question].join('\n\n');
    expect(estimateTokens(rendered) + input.answerTokens).toBeLessThan(CONTEXT_SIZE);
  });
  it('prices numbering, separators and mixed scripts without dropping an exact fit', () => {
    expect(countRowsWithinBudget(['a漢','b'], 16)).toBe(2);
    expect(countRowsWithinBudget(['a漢','b'], 15)).toBe(1);
  });
});
