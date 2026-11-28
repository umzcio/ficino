// Bounds on citation text: a paper's title and authors as stored, and the short cite (`paper_ref`) a post carries.
// Security review: the metadata model's title and authors were stored as echoed, any length and line count, and
// buildShortCite copied the title (or the upload's file name) onto every post citing the paper, from where later
// persona prompts quoted it (deliberate change 34).
import { PY_WS, pyLen, pySlice, pyStrip } from './pystr.js';

/** Longest stored paper title and title-based cite, in code points. Real titles are well under this. */
export const MAX_TITLE_CHARS = 300;

/** Longest stored author name, and longest author token in a cite, in code points. */
export const MAX_AUTHOR_CHARS = 200;

/** Longest `paper_ref` a post carries: a title-based cite plus its ` (YEAR)` suffix fits with room to spare. */
export const MAX_CITE_CHARS = 320;

const WS_RUN_RE = new RegExp(`[${PY_WS}]+`, 'g');

/**
 * `text` on one line: every whitespace run (line breaks included, as Python's `str.isspace` counts them) becomes one
 * space and the ends are stripped. Longer than `maxLen` code points, it is cut so that with a closing ellipsis it is
 * exactly `maxLen`. Ordinary single-spaced text under the cap is returned unchanged.
 */
export function oneLine(text: string, maxLen: number): string {
  const s = pyStrip(text.replace(WS_RUN_RE, ' '));
  if (pyLen(s) <= maxLen) return s;
  return pySlice(s, 0, maxLen - 1) + '…';
}
