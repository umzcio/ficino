import { describe, expect, it } from 'vitest';
import { MAX_FILENAME_CHARS, sanitizeUploadFilename } from '../../src/shared/filename.js';
import { pyLen } from '../../src/shared/pystr.js';

describe('sanitizeUploadFilename', () => {
  it('leaves ordinary names unchanged', () => {
    for (const n of ['paper.pdf', 'My  Paper (2024) v2.PDF', ' leading.pdf', 'résumé – draft.pdf', '论文.pdf']) {
      expect(sanitizeUploadFilename(n)).toBe(n);
    }
  });

  it('puts the name on one line: C0, DEL, C1 and the line/paragraph separators become spaces', () => {
    expect(sanitizeUploadFilename('a\r\nb\tc\u0000d\u007fe\u0085f\u2028g\u2029h.pdf')).toBe('a  b c d e f g h.pdf');
  });

  it(`cuts a long name to ${MAX_FILENAME_CHARS} code points and keeps the extension as sent`, () => {
    const out = sanitizeUploadFilename(`${'x'.repeat(10_000)}.PdF`);
    expect(pyLen(out)).toBe(MAX_FILENAME_CHARS);
    expect(out.endsWith('.PdF')).toBe(true);
    expect(out.slice(0, -4)).toBe('x'.repeat(MAX_FILENAME_CHARS - 4));
  });

  it('counts code points and never splits a surrogate pair', () => {
    const out = sanitizeUploadFilename(`${'😀'.repeat(300)}.pdf`);
    expect(pyLen(out)).toBe(MAX_FILENAME_CHARS);
    expect(out).toBe(`${'😀'.repeat(MAX_FILENAME_CHARS - 4)}.pdf`);
    expect(out).not.toMatch(/[\uD800-\uDFFF]/u); // no lone surrogate
  });

  it('a name at the cap is unchanged; one over it is cut', () => {
    const at = `${'a'.repeat(MAX_FILENAME_CHARS - 4)}.pdf`;
    expect(sanitizeUploadFilename(at)).toBe(at);
    expect(sanitizeUploadFilename(`b${at}`)).toBe(`b${'a'.repeat(MAX_FILENAME_CHARS - 5)}.pdf`);
  });
});
