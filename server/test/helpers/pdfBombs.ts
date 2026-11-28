import * as mupdf from 'mupdf';

/** Save `pdf` to bytes and free it. */
function save(pdf: mupdf.PDFDocument): Uint8Array {
  try {
    const buf = pdf.saveToBuffer('compress');
    try {
      return buf.asUint8Array().slice();
    } finally {
      buf.destroy();
    }
  } finally {
    pdf.destroy();
  }
}

/** One letter page per entry, each drawing that many 'a' glyphs in 1 pt Helvetica (one text line per 1000). */
export function glyphPages(counts: number[]): Uint8Array {
  const pdf = new mupdf.PDFDocument();
  const font = pdf.addSimpleFont(new mupdf.Font('Helvetica'));
  for (const n of counts) {
    const rows: string[] = [];
    for (let left = n; left > 0; left -= 1000) rows.push(`(${'a'.repeat(Math.min(1000, left))}) '`);
    const contents = `BT /F1 1 Tf 1.2 TL 10 780 Td ${rows.join(' ')} ET`;
    pdf.insertPage(-1, pdf.addPage([0, 0, 612, 792], 0, { Font: { F1: font } }, contents));
  }
  return save(pdf);
}

/**
 * `pairs` pairs of lines, `perPage` pairs a page: a one-glyph line at twice the body size (a `# ` heading to the
 * markdown pass) and a two-glyph body line. The chunker starts a section at every heading, so each pair is a chunk.
 */
export function headingPairs(pairs: number, perPage = 15): Uint8Array {
  const pdf = new mupdf.PDFDocument();
  const font = pdf.addSimpleFont(new mupdf.Font('Helvetica'));
  for (let start = 0; start < pairs; start += perPage) {
    const rows: string[] = [];
    for (let i = start; i < Math.min(pairs, start + perPage); i++) rows.push("/F1 20 Tf (a) ' /F1 10 Tf (bb) '");
    const contents = `BT 22 TL 72 770 Td ${rows.join(' ')} ET`;
    pdf.insertPage(-1, pdf.addPage([0, 0, 612, 792], 0, { Font: { F1: font } }, contents));
  }
  return save(pdf);
}

/**
 * A one-page PDF of nested form XObjects: the page draws form `depth`, and every form draws the one below it
 * `fanout` times, so the page runs `leaf` fanout^depth times from a file of a couple of kilobytes.
 */
export function formBomb(depth: number, fanout: number, leaf: string): Uint8Array {
  const pdf = new mupdf.PDFDocument();
  const font = pdf.addSimpleFont(new mupdf.Font('Helvetica'));
  const form = (body: string, resources: Record<string, unknown>) =>
    pdf.addStream(body, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 612, 792], Resources: resources });
  let inner = form(leaf, { Font: { F1: font } });
  const draw = Array.from({ length: fanout }, () => '/X Do').join('\n');
  for (let d = 0; d < depth; d++) inner = form(draw, { XObject: { X: inner } });
  pdf.insertPage(-1, pdf.addPage([0, 0, 612, 792], 0, { XObject: { X: inner } }, '/X Do'));
  return save(pdf);
}

/**
 * A text line `# ` plus `headingChars` glyphs, drawn in a 0.002 pt font so it fits on the page (the markdown pass
 * keeps it as a `#` line, which the chunker reads as a heading), then `pages` pages of `linesPerPage` lines of
 * short sentences in 1 pt Helvetica: one long section that splits into many chunks.
 */
export function longHeadingPaper(headingChars: number, pages: number, linesPerPage = 40): Uint8Array {
  const pdf = new mupdf.PDFDocument();
  const font = pdf.addSimpleFont(new mupdf.Font('Helvetica'));
  const line = "(Alpha beta gamma delta. Alpha beta gamma delta. Alpha beta gamma delta. Alpha beta gamma delta.) '";
  const body = `/F1 1 Tf ${Array<string>(linesPerPage).fill(line).join(' ')}`;
  for (let i = 0; i < pages; i++) {
    const heading = i === 0 ? `/F1 0.002 Tf (# ${'a'.repeat(headingChars)}) Tj ` : '';
    const contents = `BT 1.2 TL 10 780 Td ${heading}${body} ET`;
    pdf.insertPage(-1, pdf.addPage([0, 0, 612, 792], 0, { Font: { F1: font } }, contents));
  }
  return save(pdf);
}
