import { describe, expect, it } from 'vitest';
import { MAX_AUTHOR_CHARS, MAX_CITE_CHARS, MAX_TITLE_CHARS, oneLine } from '../../src/shared/cite.js';
import { pyLen } from '../../src/shared/pystr.js';

describe('oneLine', () => {
  it('leaves ordinary text unchanged', () => {
    expect(oneLine('Attention Is Not Enough', 300)).toBe('Attention Is Not Enough');
    expect(oneLine('paper.pdf', 300)).toBe('paper.pdf');
    expect(oneLine('', 300)).toBe('');
  });

  it('turns every whitespace run, line breaks included, into one space and strips the ends', () => {
    expect(oneLine('  A\n\nB\r\nC D E\u0085F\x1cG\tH  ', 300)).toBe('A B C D E F G H');
  });

  it('cuts to maxLen code points, the last one an ellipsis', () => {
    const out = oneLine('😀'.repeat(400), 300);
    expect(pyLen(out)).toBe(300);
    expect(out).toBe('😀'.repeat(299) + '…');
    expect(oneLine('x'.repeat(300), 300)).toBe('x'.repeat(300));
  });

  it('caps are ordered so a title cite fits the cite cap', () => {
    expect(MAX_TITLE_CHARS).toBeLessThan(MAX_CITE_CHARS);
    expect(MAX_AUTHOR_CHARS).toBeLessThan(MAX_CITE_CHARS);
  });
});
