import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { archivistChunksText } from '../../src/conversations/archivist.js';
import { dmChunksText, replyChunksText } from '../../src/conversations/prompts.js';
import { buildPaperSummaryPrompt, buildSynthesisPrompt } from '../../src/conversations/summaryParse.js';
import { classifyContradiction } from '../../src/feed/llmPost.js';
import { buildPostPrompt } from '../../src/feed/prompts.js';
import type { Chunk, Persona, Personas } from '../../src/feed/types.js';
import { providerConfig } from '../../src/providers/config.js';
import { fakeProviders } from '../helpers/fakeProviders.js';
import { testSql } from '../helpers/db.js';

// Security review: every prompt that fences a stored chunk ran the role-marker regex (quadratic on lines of `>`, `#`,
// blanks ...) over the whole chunk, which could be a 200,000-character page, blocking the API's or the worker's event
// loop for tens of seconds. Each builder over such chunks must now finish in a few milliseconds.
const PAGE = 200_000; // the default MAX_PAGE_CHARS
const HOSTILE = ['>\n'.repeat(PAGE / 2), '\n'.repeat(PAGE), ' \n'.repeat(PAGE / 2), 'system' + '\n'.repeat(PAGE - 6)];
const BUDGET_MS = 250;

const elapsed = async (fn: () => unknown): Promise<number> => {
  const t0 = performance.now();
  await fn();
  return performance.now() - t0;
};

type Case = { args: Record<string, any> };
const golden = (JSON.parse(
  readFileSync(new URL('../fixtures/goldens/persona-prompts.json', import.meta.url), 'utf8'),
) as Case[])[0]!.args;
const personas: Personas = new Map(
  Object.entries(golden.personas as Record<string, Record<string, unknown>>).map(([key, p]) => [key, { key, ...p } as Persona]),
);

describe.each(HOSTILE.map((text, i) => [i, text] as const))('prompt builders over a page-sized hostile chunk (#%i)', (_i, text) => {
  const chunk = { id: 'c1', paper_id: 'p1', paper_title: text, section: text, content: text, score: 1 } as Chunk;

  it('feed post prompt', async () => {
    const ms = await elapsed(() =>
      buildPostPrompt({ rng: () => 0, sql: testSql(), personas, personaKey: golden.persona_key, postType: 'post', chunks: [chunk, chunk, chunk] }),
    );
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it('reply and DM grounding', async () => {
    expect(await elapsed(() => replyChunksText([chunk, chunk, chunk]))).toBeLessThan(BUDGET_MS);
    expect(await elapsed(() => dmChunksText([chunk, chunk, chunk]))).toBeLessThan(BUDGET_MS);
  });

  it('paper summary and synthesis', async () => {
    const row = { section: text, content: text };
    expect(await elapsed(() => buildPaperSummaryPrompt({ title: text, filename: 'f.pdf' }, [row, row, row]))).toBeLessThan(BUDGET_MS);
    const paper = { title: text, filename: 'f.pdf', sections: [text, text], contents: [text, text] };
    expect(await elapsed(() => buildSynthesisPrompt([paper, paper]))).toBeLessThan(BUDGET_MS);
  });

  it('Archivist context', async () => {
    expect(await elapsed(() => archivistChunksText([chunk, chunk, chunk]))).toBeLessThan(BUDGET_MS);
  });

  it('contradiction classification prompt', async () => {
    const p = providerConfig({}, {}, loadConfig({ OLLAMA_BASE_URL: 'http://fake-ollama:11434' }));
    const { deps } = fakeProviders({ chat: () => 'extends' });
    expect(await elapsed(() => classifyContradiction(p, deps, text, text))).toBeLessThan(BUDGET_MS);
  });
});
