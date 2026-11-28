// Bounds on a chunk's section name and on the post `sources` built from chunks (security review: a heading of any
// length was the section name of every chunk after it, so one paper could hold and store gigabytes).
import { pySlice } from './pystr.js';

/**
 * Longest section name, in code points. The chunker cuts a heading-derived name to this, and every reader that
 * returns or persists a stored `chunks.section` cuts it again (rows written before the cap keep their full name).
 * Real section names are short (the goldens' longest is under 40).
 */
export const MAX_SECTION_CHARS = 200;

/** Longest `content` of a post source, in code points: `buildPostSources` has always cut it to this. */
export const POST_SOURCE_CONTENT_CHARS = 300;

/** The first `MAX_SECTION_CHARS` code points of a section name (never splits a surrogate pair). */
export function capSection(name: string): string {
  return pySlice(name, 0, MAX_SECTION_CHARS);
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * A stored post's `sources` as an API response returns them: in each object source, a string `section` is cut to
 * `MAX_SECTION_CHARS` and a string `content` to `POST_SOURCE_CONTENT_CHARS` code points. Anything else (a non-list,
 * a non-object element, other keys and value types) passes through unchanged; the stored value is not modified.
 */
export function boundPostSources(sources: unknown): unknown {
  if (!Array.isArray(sources)) return sources;
  return sources.map((src) => {
    if (!isObject(src)) return src;
    const out = { ...src };
    if (typeof out.section === 'string') out.section = capSection(out.section);
    if (typeof out.content === 'string') out.content = pySlice(out.content, 0, POST_SOURCE_CONTENT_CHARS);
    return out;
  });
}
