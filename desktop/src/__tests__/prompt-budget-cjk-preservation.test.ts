import { describe, expect, it } from 'vitest';
import { CONTEXT_SIZE, capHistoryByEstimatedTokens, countRowsWithinBudget, estimateTokens, groundedContextBudgetChars } from '../../main/backend/inference/prompt-budget.js';

describe('question-tail preservation (#413)', () => {
  it.each(['漢', '한', 'あ', '𠀋'])('charges dense %s rows before admitting them', (glyph) => {
    const input = {
      answerTokens: 1024, systemPrompt: 'System', groundedInstruction: 'Use evidence',
      question: 'Where do I go?', cappedHistoryText: '項'.repeat(900), truncationChars: 32000,
    };
    const budget = groundedContextBudgetChars(input);
    const rows = [glyph.repeat(glyph.length === 2 ? 1100 : 2200), glyph.repeat(6000), 'small'];
    const n = countRowsWithinBudget(rows, budget);
    expect(n).toBe(1);
    const rendered = [input.systemPrompt, input.cappedHistoryText, input.groundedInstruction,
      '[1] ' + rows[0], 'Question: ' + input.question].join('\n\n');
    expect(estimateTokens(rendered) + input.answerTokens).toBeLessThan(CONTEXT_SIZE);
  });
  it.each(['𠀋', '😀', '\ud800', '\udfff'])('reserves byte fallback for %j without splitting history', glyph => {
    const cost = new TextEncoder().encode(glyph).length;
    const expected = glyph.length === 2 ? glyph : '\ufffd';
    expect(estimateTokens(glyph)).toBe(cost);
    expect(countRowsWithinBudget([glyph], 4 + cost * 4)).toBe(1);
    expect(countRowsWithinBudget([glyph], 3 + cost * 4)).toBe(0);
    const turns = [{ role: 'user' as const, content: 'abcde' + glyph }];
    expect(capHistoryByEstimatedTokens(turns, cost)[0]!.content).toBe(expected);
    expect(capHistoryByEstimatedTokens(turns, cost - 1)[0]!.content).toBe('');
  });
  it('prices numbering, separators and mixed scripts without dropping an exact fit', () => {
    expect(countRowsWithinBudget(['a漢','b'], 16)).toBe(2);
    expect(countRowsWithinBudget(['a漢','b'], 15)).toBe(1);
  });
});
