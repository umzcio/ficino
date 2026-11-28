// Prompt-injection defenses (port of shared/ficino_shared/sanitize.py).

import { PY_WS, pySlice, pyStrip } from './pystr.js';

const MAX_BLOCK_LEN = 8000;

// Role markers stripped at the start of a line. `(?<![^\n])` is "start of
// line" with Python's MULTILINE semantics (only \n counts, unlike JS `^`/m).
// This must strip a SUPERSET of what the Python regex strips (extra stripping,
// e.g. U+FEFF via JS \s, is fine): Python's Unicode \s also covers
// \x1c-\x1f and \x85, and its IGNORECASE folds U+017F (handled by the `u`
// flag) and dotted/dotless i, which Python treats as `i` in every keyword (hence `[i\u0131\u0130]` in assistant, ai and instruction).
//
// The leading decoration class contains \n, so one marker's decoration can span earlier blank or decoration-only
// lines (and is stripped with it, as in Python). That also made the pattern quadratic: from every line start in a long
// run of such lines it scanned to the end of the run and backed off a character at a time (security review). The
// second lookbehind skips a line start whose previous line is decoration only: the attempt from that previous line
// start covered the same run and ended at the same place (a keyword is never decoration, so only the longest
// decoration prefix can be followed by one), so it already matched past this line or failed as this one would. The
// matches, and so the output, are unchanged; each line start is now tried only once per run, so the cost is linear.
// The lookbehind reads back over one line only: its class leaves out \n.
const MARKER_DECORATION = '\\s\\x1c-\\x1f\\x85>*_#-';
const ROLE_MARKER_RE = new RegExp(
  `(?<![^\\n])(?<!(?<![^\\n])(?:(?!\\n)[${MARKER_DECORATION}])*\\n)[${MARKER_DECORATION}]*` +
    '(system|ass[i\\u0131\\u0130]stant|human|user|a[i\\u0131\\u0130]|[i\\u0131\\u0130]nstruct[i\\u0131\\u0130]on)[\\s\\x1c-\\x1f\\x85]*:[ \\t]*',
  'giu',
);

// Python's `\s` on str (not JS's: Python adds \x1c-\x1f and \x85, and leaves out U+FEFF).
const PY_WS_RUN_RE = new RegExp(`[${PY_WS}]+`, 'g');

const FENCE_OPEN = '<untrusted>';
const FENCE_CLOSE = '</untrusted>';

// Anything a model could read as an opening or closing fence tag. Python escaped only the exact strings
// `<untrusted>` and `</untrusted>`; this also catches any case (Unicode case folding via the `iu` flags, so U+017F
// counts as `s`), fullwidth and small-form brackets and letters, a backslash or fullwidth slash, and whitespace or
// invisible format characters (\p{Cf}: zero-width space, soft hyphen, ...) anywhere inside the tag, plus attributes
// before the closing bracket. A tag with no closing bracket is still caught by its opening one. Each gap is a class
// that cannot match the character after it, so matching stays linear.
const TAG_GAP = '[\\s\\x1c-\\x1f\\x85\\p{Cf}]*';
const TAG_LETTERS = Array.from('untrusted', (ch) => `[${ch}${String.fromCodePoint(ch.codePointAt(0)! - 0x61 + 0xff41)}]`);
const TAG_NAME = TAG_LETTERS.join(TAG_GAP);
const TAG_OPEN = '[<\\uff1c\\ufe64]';
const TAG_SLASH = `${TAG_GAP}(?:[/\\\\\\uff0f]${TAG_GAP})?`;
const FENCE_TAG_RE = new RegExp(
  `${TAG_OPEN}(${TAG_SLASH}${TAG_NAME})([^<>\\uff1c\\uff1e\\ufe64\\ufe65]{0,256})([>\\uff1e\\ufe65])?`,
  'giu',
);

// A tag cut off by the end of the text: an opening bracket, then (gaps allowed as above) an optional slash and the
// first letters of the name, up to the end. Only text cut to the input window can end in one (see inputWindow).
const TAG_PREFIX = TAG_LETTERS.reduceRight((rest, letter) => `${letter}${TAG_GAP}${rest && `(?:${rest})?`}`, '');
const TRAILING_PARTIAL_TAG_RE = new RegExp(`${TAG_OPEN}${TAG_SLASH}(?:${TAG_PREFIX})?$`, 'iu');

/**
 * Escape every fence-tag look-alike as HTML entities, in place. For the exact tags this gives the strings the Python
 * source used (`&lt;untrusted&gt;`, `&lt;/untrusted&gt;`); other text is unchanged.
 */
function escapeFenceTags(s: string): string {
  return s.replace(FENCE_TAG_RE, (_m, name: string, rest: string, close: string | undefined) =>
    `&lt;${name}${rest}${close === undefined ? '' : '&gt;'}`,
  );
}

/** Python-style text[:n] (counts code points, not UTF-16 units). */
function headCodePoints(s: string, n: number): string | null {
  if (s.length <= n) return null; // UTF-16 length >= code point count
  const cps = Array.from(s);
  return cps.length > n ? cps.slice(0, n).join('') : null;
}

export function stripRoleMarkers(text: string): string {
  if (!text) return '';
  return text.replace(ROLE_MARKER_RE, '');
}

/**
 * The most code points of input that `fenceUntrusted` and `sanitizeInline` run their passes on, for an output limit
 * of `maxLen` (security review: they ran them over a whole stored chunk, which could be a 200,000-character page,
 * and truncated only afterwards). The slack over `maxLen` covers what the passes remove from ordinary text (role
 * markers, collapsed whitespace), so the cut never shows there: the output is the one the whole text gave.
 */
export function inputWindow(maxLen: number): number {
  return 2 * maxLen + 1024;
}

/** The text cut to `inputWindow(maxLen)` code points (never splitting a surrogate pair), and whether it was cut. */
function cutToWindow(text: string, maxLen: number): { text: string; cut: boolean } {
  const window = inputWindow(maxLen);
  if (!Number.isSafeInteger(window) || window < 0 || text.length <= window) return { text, cut: false };
  const head = pySlice(text, 0, window);
  return { text: head, cut: head.length < text.length };
}

/** Escape the bracket of a fence tag that the end of a cut text broke off (`<`, `</unt`, ...). */
function escapeTrailingPartialTag(s: string): string {
  return s.replace(TRAILING_PARTIAL_TAG_RE, (m) => `&lt;${m.slice(1)}`);
}

/**
 * Role markers stripped and fence tags escaped, over at most `inputWindow(maxLen)` code points of `text`. When the cut
 * ends partway into a fence tag, that tag's bracket is escaped as the whole tag's would have been; when it ends partway
 * into a role marker, the marker has lost its colon, so what is left of it is plain text.
 */
function cleanWindow(text: string, maxLen: number): { cleaned: string; cut: boolean } {
  const { text: head, cut } = cutToWindow(text, maxLen);
  const cleaned = escapeFenceTags(stripRoleMarkers(head));
  return { cleaned: cut ? escapeTrailingPartialTag(cleaned) : cleaned, cut };
}

export function fenceUntrusted(text: string, maxLen: number = MAX_BLOCK_LEN): string {
  if (!text) return `${FENCE_OPEN}${FENCE_CLOSE}`;

  const { cleaned: whole, cut } = cleanWindow(text, maxLen);
  let cleaned = whole;

  const head = headCodePoints(cleaned, maxLen);
  if (head !== null) cleaned = head + '… [truncated]';
  else if (cut) cleaned += '… [truncated]';

  return `${FENCE_OPEN}${cleaned}${FENCE_CLOSE}`;
}

export function sanitizeInline(text: string | null | undefined, maxLen = 200): string {
  if (text === null || text === undefined) return '';
  const { cleaned, cut } = cleanWindow(String(text), maxLen);
  let s = pyStrip(cleaned.replace(PY_WS_RUN_RE, ' '));
  const head = headCodePoints(s, maxLen);
  if (head !== null) s = head + '…';
  else if (cut) s += '…';
  return s;
}

/**
 * The first `maxLen` code points of `text` with role markers stripped and fence tags escaped (a tag the cut broke off
 * included), line breaks kept: for an untrusted excerpt that a caller keeps on one line another way, such as a JSON
 * string literal in a prompt. Ordinary text gives exactly its first `maxLen` code points.
 */
export function scrubUntrusted(text: string, maxLen: number): string {
  const head = pySlice(text, 0, maxLen);
  const cleaned = escapeFenceTags(stripRoleMarkers(head));
  return head.length < text.length ? escapeTrailingPartialTag(cleaned) : cleaned;
}

export { MAX_BLOCK_LEN };
