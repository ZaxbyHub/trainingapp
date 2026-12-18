import { describe, expect, it } from 'vitest';
import { capHistoryToBudget, computeReservedTokens, fitContextRows } from '../rag-orchestrator';

describe('CJK prompt reservations (#413)', () => {
  const base = { systemPrompt: '', question: '', historyText: '' };
  it.each(['漢','한','あ','𠀋'])('accounts for %s in every channel', glyph => {
    const text = glyph.repeat(400);
    for (const channel of ['question','systemPrompt','historyText','pinnedContext','groundedInstruction']) {
      expect(computeReservedTokens({...base, [channel]:text}) - computeReservedTokens(base)).toBe(new TextEncoder().encode(text).length);
    }
    const turns = capHistoryToBudget([{ role:'user', content:text }], 101);
    expect(turns[0]!.content.length).toBeLessThanOrEqual(101);
    expect(turns[0]!.content).not.toMatch(/[\ud800-\udbff]$/);
  });
  it.each(['𠀋', '😀', '\ud800', '\udfff'])('reserves byte fallback for %j without splitting history', glyph => {
    const cost = new TextEncoder().encode(glyph).length;
    const expected = glyph.length === 2 ? glyph : '\ufffd';
    const turns = [{ role: 'user' as const, content: glyph + glyph }];
    expect(capHistoryToBudget(turns, cost + 1)[0]!.content).toBe(expected);
    expect(capHistoryToBudget(turns, cost - 1)[0]!.content).toBe('');
    expect(fitContextRows([{text:glyph}], 6 + cost * 4)).toHaveLength(1);
    expect(fitContextRows([{text:glyph}], 5 + cost * 4)).toHaveLength(0);
  });
  it('includes labels and separators and drops whole oversized rows', () => {
    const rows = [{text:'漢'.repeat(2000)}, {text:'next'}];
    expect(fitContextRows(rows, 24005)).toEqual([rows[1]]);
    expect(fitContextRows(rows, 24006)).toEqual([rows[0]]);
    expect(fitContextRows(rows, 24016)).toEqual(rows);
  });
  it('preserves existing Latin estimates', () => {
    expect(computeReservedTokens({...base,question:'a'.repeat(400)}) - computeReservedTokens(base)).toBe(100);
  });
});
