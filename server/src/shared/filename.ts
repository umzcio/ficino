// Bound on an uploaded paper's file name (security review, deliberate change 38). The name is client-supplied and
// shown, logged and copied into citations, alerts and the audit log, so it is stored as one short line.
import { pyLen, pySlice } from './pystr.js';

/** Longest stored file name, in code points (the usual file-system name limit). `papers.filename` enforces it too. */
export const MAX_FILENAME_CHARS = 255;

/** C0 controls, DEL, C1 controls, and the Unicode line and paragraph separators. The migration uses the same set. */
const LINE_BREAKING_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/** The extension a cut keeps: the last four code points when they spell `.pdf` in any case (all the route accepts). */
function pdfExtension(name: string): string {
  const tail = name.slice(-4);
  return tail.toLowerCase() === '.pdf' ? tail : '';
}

/**
 * An upload's file name as stored: every control or line-breaking character becomes a space, and a name longer than
 * `MAX_FILENAME_CHARS` code points keeps its first code points and its `.pdf` extension (as sent) so that it is
 * exactly the cap; a surrogate pair is never split. Ordinary names are returned unchanged.
 */
export function sanitizeUploadFilename(name: string): string {
  const s = name.replace(LINE_BREAKING_RE, ' ');
  if (pyLen(s) <= MAX_FILENAME_CHARS) return s;
  const ext = pdfExtension(s);
  return pySlice(s, 0, MAX_FILENAME_CHARS - ext.length) + ext;
}
