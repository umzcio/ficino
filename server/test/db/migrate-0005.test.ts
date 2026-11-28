// Migration 0005 (deliberate change 38): oversized file names already stored, and their copies, are cut; new
// annotations and bookmarks are bounded by the schema while rows stored before stay as they are.
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate.js';
import { createSql, type Sql } from '../../src/db/sql.js';
import { createScratchDb } from '../helpers/db.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));

let scratch: Awaited<ReturnType<typeof createScratchDb>>;
let sql: Sql;
let before: string;
const ids = { user: randomUUID(), ws: randomUUID(), feed: randomUUID(), paper: randomUUID(), ok: randomUUID(), up: randomUUID() };
const LONG = `${'n'.repeat(5000)}.PDF`;
const CUT = `${'n'.repeat(251)}.PDF`;
const BIG_NOTE = 'w'.repeat(20_000);
const BIG_SNAPSHOT = { content: 's'.repeat(200_000) };

beforeAll(async () => {
  scratch = await createScratchDb();
  sql = createSql(scratch.url, { max: 2 });
  before = await mkdtemp(join(tmpdir(), 'mig-0004-'));
  for (const f of await readdir(MIGRATIONS_DIR)) {
    if (/^000[1-4]_.*\.sql$/.test(f)) await copyFile(join(MIGRATIONS_DIR, f), join(before, f));
  }
  await migrate(sql, before);

  await sql`INSERT INTO users (id, email) VALUES (${ids.user}, 'm@ficino.dev')`;
  await sql`INSERT INTO corpora (id, user_id, name) VALUES (${ids.ws}, ${ids.user}, 'w')`;
  await sql`
    INSERT INTO papers (id, user_id, corpus_id, filename, file_path) VALUES
      (${ids.paper}, ${ids.user}, ${ids.ws}, ${LONG}, ''),
      (${ids.ok}, ${ids.user}, ${ids.ws}, ${'line\r\nbreak.pdf'}, '')`;
  await sql`
    INSERT INTO audit_log (user_id, action, resource_type, metadata) VALUES
      (${ids.user}, 'paper.delete', 'paper', ${sql.json({ filename: LONG, corpus_id: ids.ws })}),
      (${ids.user}, 'paper.delete', 'paper', ${sql.json({ filename: 'short.pdf' })})`;
  await sql`
    INSERT INTO alerts (user_id, alert_type, title, body, metadata) VALUES
      (${ids.user}, 'stale_paper', 'Unused paper', ${`"${LONG}" has been in your corpus`},
       ${sql.json({ paper_id: ids.paper, paper_title: LONG })}),
      (${ids.user}, 'info', 't', 'short body', ${sql.json({ paper_title: 'A Real Title' })})`;
  const sources = [{ paper_title: LONG, content: 'c' }, { paper_title: 'Kept', content: 'd' }, 'odd'];
  await sql`
    INSERT INTO feeds (id, user_id, corpus_id, posts, post_count) VALUES
      (${ids.feed}, ${ids.user}, ${ids.ws}, ${sql.json([{ content: 'p0', sources }, { content: 'p1' }, 7])}, 3)`;
  await sql`
    INSERT INTO user_posts (id, user_id, corpus_id, content, sources) VALUES
      (${ids.up}, ${ids.user}, ${ids.ws}, 'hi', ${sql.json(sources)})`;
  await sql`INSERT INTO annotations (user_id, feed_id, post_index, body) VALUES (${ids.user}, ${ids.feed}, 0, ${BIG_NOTE})`;
  await sql`
    INSERT INTO bookmarks (user_id, feed_id, post_index, message_index, post_snapshot)
    VALUES (${ids.user}, ${ids.feed}, 0, -1, ${sql.json(BIG_SNAPSHOT)})`;

  await migrate(sql, MIGRATIONS_DIR);
});

afterAll(async () => {
  await sql?.end();
  await scratch?.drop();
  if (before) await rm(before, { recursive: true, force: true });
});

it('cuts stored file names to 255 code points with their extension, and puts them on one line', async () => {
  const rows = await sql`SELECT id, filename FROM papers ORDER BY filename DESC`;
  expect(Object.fromEntries(rows.map((r) => [r.id, r.filename]))).toEqual({
    [ids.paper]: CUT,
    [ids.ok]: 'line  break.pdf',
  });
});

it('the column refuses a name over the cap from now on', async () => {
  await expect(
    sql`INSERT INTO papers (user_id, corpus_id, filename, file_path) VALUES (${ids.user}, ${ids.ws}, ${'x'.repeat(256)}, '')`,
  ).rejects.toMatchObject({ code: '23514' });
});

it('cuts the copies: audit metadata, alert text and post sources; leaves short values alone', async () => {
  const audit = await sql`SELECT metadata FROM audit_log ORDER BY char_length(metadata ->> 'filename') DESC`;
  expect(audit.map((r) => r.metadata)).toEqual([{ filename: CUT, corpus_id: ids.ws }, { filename: 'short.pdf' }]);

  const alerts = await sql`SELECT body, metadata FROM alerts ORDER BY alert_type DESC`;
  expect(alerts[0]!.metadata).toEqual({ paper_id: ids.paper, paper_title: `${'n'.repeat(296)}.PDF` });
  expect([...alerts[0]!.body].length).toBe(2000);
  expect(alerts[0]!.body.endsWith('…')).toBe(true);
  expect(alerts[1]).toEqual({ body: 'short body', metadata: { paper_title: 'A Real Title' } });

  const cutSources = [{ paper_title: `${'n'.repeat(296)}.PDF`, content: 'c' }, { paper_title: 'Kept', content: 'd' }, 'odd'];
  const [feed] = await sql`SELECT posts FROM feeds WHERE id = ${ids.feed}`;
  expect(feed!.posts).toEqual([{ content: 'p0', sources: cutSources }, { content: 'p1' }, 7]);
  const [up] = await sql`SELECT sources FROM user_posts WHERE id = ${ids.up}`;
  expect(up!.sources).toEqual(cutSources);
});

it('keeps annotations and bookmarks stored before, and refuses new oversized ones', async () => {
  const [a] = await sql`SELECT char_length(body)::int AS n FROM annotations`;
  expect(a!.n).toBe(20_000);
  const [b] = await sql`SELECT count(*)::int AS n FROM bookmarks`;
  expect(b!.n).toBe(1);
  await expect(
    sql`INSERT INTO annotations (user_id, feed_id, post_index, body) VALUES (${ids.user}, ${ids.feed}, 1, ${'w'.repeat(10_001)})`,
  ).rejects.toMatchObject({ code: '23514' });
  await sql`INSERT INTO annotations (user_id, feed_id, post_index, body) VALUES (${ids.user}, ${ids.feed}, 2, ${'w'.repeat(10_000)})`;
  await expect(
    sql`INSERT INTO bookmarks (user_id, feed_id, post_index, message_index, post_snapshot)
        VALUES (${ids.user}, ${ids.feed}, 1, -1, ${sql.json(BIG_SNAPSHOT)})`,
  ).rejects.toMatchObject({ code: '23514' });
});
