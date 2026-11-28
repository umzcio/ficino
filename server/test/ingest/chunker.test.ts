import { readFileSync } from 'node:fs';
import { serialize } from 'node:v8';
import { describe, expect, it } from 'vitest';
import { Tiktoken } from 'js-tiktoken/lite';
import cl100k_base from 'js-tiktoken/ranks/cl100k_base';
import { chunkMarkdown, countTokens, MAX_CHUNK_CHARS } from '../../src/ingest/chunker.js';
import { PdfLimitError } from '../../src/ingest/pdf.js';
import { MAX_SECTION_CHARS } from '../../src/shared/section.js';

// Goldens come from worker/lib/chunker.py; see test/fixtures/goldens/README.md (tag `python-final`).
const fx = (name: string): string => readFileSync(new URL(`../fixtures/goldens/${name}`, import.meta.url), 'utf8');
type Case = { name: string; markdown: string; max_tokens: number };
const inputs = JSON.parse(fx('chunker-inputs.json')) as Case[];
const golden = JSON.parse(fx('chunker.json')) as { name: string; chunks: unknown[] }[];

describe('chunkMarkdown', () => {
  it('has at least 12 cases, all with goldens', () => {
    expect(inputs.length).toBeGreaterThanOrEqual(12);
    expect(golden.map((g) => g.name)).toEqual(inputs.map((i) => i.name));
  });

  for (const c of inputs) {
    it(`matches the Python golden: ${c.name}`, () => {
      const want = golden.find((g) => g.name === c.name)!;
      expect(chunkMarkdown(c.markdown, c.max_tokens)).toEqual(want.chunks);
    });
  }

  it('defaults maxTokens to 800', () => {
    const sample = inputs.find((i) => i.name === 'sample 800')!;
    expect(chunkMarkdown(sample.markdown)).toEqual(golden.find((g) => g.name === 'sample 800')!.chunks);
  });
});

/** `n` one-word sections, the shape of a PDF that alternates oversized one-glyph headings with one-glyph lines. */
const headingPairs = (n: number): string => Array.from({ length: n }, (_, i) => `\n# h${i}\n\nb${i}`).join('\n');

// Security review: text under MAX_PAPER_CHARS could still split into hundreds of thousands of chunks (a section per
// heading), each embedded and stored at once, so the chunker stops at a per-paper ceiling (MAX_PAPER_CHUNKS).
describe('chunkMarkdown maxChunks (the per-paper chunk ceiling)', () => {
  it('returns the same chunks as without a ceiling when the paper has exactly maxChunks chunks', () => {
    const want = chunkMarkdown(headingPairs(5), 800);
    expect(want).toHaveLength(5);
    expect(chunkMarkdown(headingPairs(5), 800, 5)).toEqual(want);
    for (const c of inputs) {
      const all = chunkMarkdown(c.markdown, c.max_tokens);
      expect(chunkMarkdown(c.markdown, c.max_tokens, Math.max(1, all.length))).toEqual(all);
    }
  });

  it('throws a PdfLimitError naming the ceiling once the paper would have one chunk more', () => {
    let err: unknown;
    try {
      chunkMarkdown(headingPairs(6), 800, 5);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PdfLimitError);
    expect((err as Error).message).toBe('Paper text splits into more than 5 chunks (the per-paper limit)');
    // A long section split by tokens counts every chunk it makes.
    const long = `# Results\n\n${Array.from({ length: 40 }, (_, i) => `Sentence ${i} has a few words in it.`).join(' ')}`;
    const n = chunkMarkdown(long, 20).length;
    expect(n).toBeGreaterThan(3);
    expect(() => chunkMarkdown(long, 20, n - 1)).toThrow(`more than ${n - 1} chunks`);
  });

  it('does not count the skipped reference sections', () => {
    const md = `${headingPairs(5)}\n# References\n\nOne. Two.\n# Bibliography\n\nThree.`;
    expect(chunkMarkdown(md, 800, 5)).toEqual(chunkMarkdown(md, 800));
  });

  it('stops at the ceiling instead of chunking the rest of a huge paper first', () => {
    const md = headingPairs(300_000); // about 3.3M characters, one chunk per heading
    let t = performance.now();
    expect(() => chunkMarkdown(md, 800, 10)).toThrow(PdfLimitError);
    const stopped = performance.now() - t;
    t = performance.now();
    expect(chunkMarkdown(md, 800)).toHaveLength(300_000);
    const whole = performance.now() - t;
    expect(stopped).toBeLessThan(whole / 4);
  });
});

/** Code points, as Python's len(). */
const cpLen = (s: string): number => Array.from(s).length;

/** `n` sentences of ordinary text in paragraphs of 30: thousands of chunks at a small `maxTokens`. */
const sentences = (n: number): string =>
  Array.from({ length: n }, (_, i) => `Sentence ${i} has a handful of ordinary words.${i % 30 === 29 ? '\n\n' : ' '}`).join('');

// Security review: a heading line of any length became the section name, and every chunk of the section repeats it,
// so one paper with a ~200k-character heading and thousands of chunks held and stored gigabytes. The name is capped.
describe('chunkMarkdown section names are capped at MAX_SECTION_CHARS', () => {
  it('is a small fixed number of code points, above every golden section name', () => {
    expect(MAX_SECTION_CHARS).toBe(200);
    const longest = Math.max(...golden.flatMap((g) => (g.chunks as Array<{ section: string }>).map((c) => cpLen(c.section))));
    expect(longest).toBeLessThan(MAX_SECTION_CHARS);
  });

  it('caps a huge heading followed by thousands of chunks, so the chunk array stays bounded', () => {
    const heading = 'Q'.repeat(199_990);
    const md = `# ${heading}\n\n${sentences(30_000)}`;
    const chunks = chunkMarkdown(md, 100, 10_000);
    expect(chunks.length).toBeGreaterThan(3000);
    for (const c of chunks) expect(c.section).toBe('q'.repeat(MAX_SECTION_CHARS));
    // What the PDF thread posts to the main thread: the text once, plus a capped name per chunk.
    const bytes = serialize(chunks).length;
    expect(bytes).toBeLessThan(md.length - heading.length + chunks.length * (MAX_SECTION_CHARS + 128));
  });

  it('cuts by code point after lower-casing, never splitting a surrogate pair', () => {
    const md = `# A${'😀'.repeat(300)}\n\nBody text.`;
    const [c] = chunkMarkdown(md, 800);
    expect(c!.section).toBe(`a${'😀'.repeat(MAX_SECTION_CHARS - 1)}`);
    expect(cpLen(c!.section)).toBe(MAX_SECTION_CHARS);
    expect(c!.section).not.toMatch(/[\ud800-\udbff]$/);
  });

  it('keeps a name of exactly MAX_SECTION_CHARS whole and cuts one longer', () => {
    const exact = 'x'.repeat(MAX_SECTION_CHARS);
    expect(chunkMarkdown(`## ${exact}\n\nBody.`, 800)[0]!.section).toBe(exact);
    expect(chunkMarkdown(`## ${exact}yz\n\nBody.`, 800)[0]!.section).toBe(exact);
  });

  it('still names the known sections, and still skips a long references heading', () => {
    const md = `# Results of ${'many '.repeat(100)}\n\nKept.\n\n# References ${'z'.repeat(5000)}\n\nDropped.`;
    const chunks = chunkMarkdown(md, 800);
    expect(chunks).toEqual([{ section: 'results', content: 'Kept.', chunk_index: 0, token_count: countTokens('Kept.') }]);
  });
});

// Security review: a paragraph over the token budget is split only at sentence punctuation, so a page of text with
// none (lines of `>`, `#`, `-` ...) became one chunk of up to MAX_PAGE_CHARS, and every prompt that fences a chunk
// ran its sanitizer over all of it. Chunks are now cut to MAX_CHUNK_CHARS code points.
describe('chunkMarkdown chunks are capped at MAX_CHUNK_CHARS', () => {
  const PAGE = 200_000; // the default MAX_PAGE_CHARS

  it('is far above every golden chunk and above a chunk at the largest token budget', () => {
    const longest = Math.max(...golden.flatMap((g) => (g.chunks as Array<{ content: string }>).map((c) => cpLen(c.content))));
    expect(longest).toBeLessThan(MAX_CHUNK_CHARS / 10);
    // chunk_max_tokens allows up to 4000: ordinary prose at that budget still makes whole chunks.
    const prose = sentences(4000);
    const chunks = chunkMarkdown(prose, 4000);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(cpLen(c.content)).toBeLessThan(MAX_CHUNK_CHARS);
    expect(chunks).toEqual(chunkMarkdown(prose, 4000, Infinity));
  });

  it('cuts a page-sized paragraph with no sentence punctuation into capped chunks, in order and losing nothing', () => {
    const page = '>\n'.repeat(PAGE / 2 - 1) + '>';
    const chunks = chunkMarkdown(page, 800);
    expect(chunks.length).toBe(Math.ceil(PAGE / MAX_CHUNK_CHARS));
    for (const c of chunks) {
      expect(cpLen(c.content)).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
      expect(c.token_count).toBe(countTokens(c.content));
      expect(c.section).toBe('untitled');
    }
    expect(chunks.map((c) => c.chunk_index)).toEqual(chunks.map((_, i) => i));
    expect(chunks.map((c) => c.content).join('')).toBe(page);
  });

  it('keeps an over-budget sentence under the cap whole, as before', () => {
    const sentence = 'word '.repeat(2000).trim();
    const [c] = chunkMarkdown(sentence, 100);
    expect(c!.content).toBe(sentence);
  });

  it('never splits a surrogate pair, and drops a piece that is only whitespace', () => {
    const md = '😀'.repeat(MAX_CHUNK_CHARS + 5);
    const chunks = chunkMarkdown(md, 100);
    expect(chunks.map((c) => cpLen(c.content))).toEqual([MAX_CHUNK_CHARS, 5]);
    for (const c of chunks) expect(c.content).not.toMatch(/^[\udc00-\udfff]|[\ud800-\udbff]$/);
    const blankTail = 'x'.repeat(MAX_CHUNK_CHARS) + ' '.repeat(MAX_CHUNK_CHARS) + 'y';
    expect(chunkMarkdown(blankTail, 100).map((c) => c.content)).toEqual(['x'.repeat(MAX_CHUNK_CHARS), 'y']);
  });

  it('counts each piece against the per-paper chunk ceiling', () => {
    const page = '#\n'.repeat(PAGE / 2);
    const n = Math.ceil(PAGE / MAX_CHUNK_CHARS);
    expect(chunkMarkdown(page, 800, n)).toHaveLength(n);
    expect(() => chunkMarkdown(page, 800, n - 1)).toThrow(PdfLimitError);
  });
});

describe('countTokens', () => {
  it('treats special-token strings as plain text', () => {
    expect(countTokens('<|endoftext|>')).toBeGreaterThan(0);
  });
});

describe('countTokens bounded cost', () => {
  // The reference encoder is quadratic on long pieces (seconds per test, more on a loaded CI runner); these tests
  // check equality, not speed, so they get room beyond vitest's 5 s default. The timing tests below keep their own bounds.
  const REFERENCE_TIMEOUT_MS = 30_000;
  // The unbounded reference: js-tiktoken's own encoder on the whole text.
  let ref: Tiktoken | null = null;
  const plain = (text: string): number => {
    ref ??= new Tiktoken(cl100k_base);
    return ref.encode(text, [], []).length;
  };

  it('equals the unbounded encoder on every golden input and its chunks', () => {
    for (const c of inputs) {
      expect(countTokens(c.markdown)).toBe(plain(c.markdown));
      for (const ch of chunkMarkdown(c.markdown, c.max_tokens)) expect(countTokens(ch.content)).toBe(plain(ch.content));
    }
  });

  it('equals the unbounded encoder on mixed text', () => {
    const samples = [
      '',
      "It's the end — we've seen 12345678 values, they'll say I'd've known.\r\n\r\n  indented\ttabs\n\n\n",
      'naïve café 東京 😀😀 𝔘𝔫𝔦𝔠𝔬𝔡𝔢 ﷺ <|endoftext|> <|fim_prefix|>x<|endofprompt|>',
      '   leading and trailing   \n  ',
      `${'word '.repeat(400)}\n${'-'.repeat(1999)}\n${' '.repeat(1500)}x`,
      `x${'😀'.repeat(1999)}y ${'a'.repeat(1999)} ${'7'.repeat(30)}`, // ' a…a' is one 2000-code-point piece
      '$$\\sum_{i=1}^{n} x_i^2$$ (see Fig. 3a); α=0.05, p<.001…',
    ];
    for (const s of samples) expect(countTokens(s)).toBe(plain(s));
  }, REFERENCE_TIMEOUT_MS);

  it('equals the unbounded encoder on seeded random text', () => {
    const alphabet = [...'aZ09 \t\r\n.,;-\'"()[]{}$\\/_<|>', 'é', 'ß', '東', 'ж', '😀', '𝔘', '\u00a0', '\u2028', 'ﷺ', "'s", "'ll", '<|endoftext|>'];
    let seed = 12345;
    const rand = (k: number): number => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % k;
    };
    for (let c = 0; c < 300; c++) {
      let s = '';
      const len = 1 + rand(400);
      for (let i = 0; i < len; i++) s += alphabet[rand(alphabet.length)]!.repeat(1 + (rand(10) === 0 ? rand(60) : 0));
      expect(countTokens(s)).toBe(plain(s));
    }
  }, REFERENCE_TIMEOUT_MS);

  it('counts 100k identical letters in well under 2 s', () => {
    const t = performance.now();
    const n = countTokens('a'.repeat(100_000));
    expect(performance.now() - t).toBeLessThan(2000);
    expect(n).toBeGreaterThan(0);
  });

  it('counts 100k spaces in well under 2 s', () => {
    const t = performance.now();
    const n = countTokens(`a${' '.repeat(100_000)}b`);
    expect(performance.now() - t).toBeLessThan(2000);
    expect(n).toBeGreaterThan(0);
  });

  it('splits pathological runs by code point without breaking surrogate pairs', () => {
    // 2001 astral chars: one piece over the cap; a split mid-pair would encode U+FFFD bytes instead.
    const s = '😀'.repeat(2001);
    expect(countTokens(s)).toBe(plain('😀'.repeat(2000)) + plain('😀'));
  }, REFERENCE_TIMEOUT_MS);

  it('chunks markdown containing a 60k-space line in well under 2 s', () => {
    const md = `# Introduction\n\nSome text here.\n\na${' '.repeat(60_000)}b\n\nMore text.\n`;
    const t = performance.now();
    const chunks = chunkMarkdown(md, 800);
    expect(performance.now() - t).toBeLessThan(2000);
    expect(chunks.length).toBeGreaterThan(0);
  });
});
