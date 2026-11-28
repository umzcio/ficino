import { beforeEach, describe, expect, it } from 'vitest';
import { client, testApp } from '../helpers/client.js';
import { resetDb, seedUsers, testSql, USER_A_ID, USER_B_ID, type Seeded } from '../helpers/db.js';

const sql = testSql();
let seeded: Seeded;
beforeEach(async () => {
  await resetDb(sql);
  seeded = await seedUsers(sql);
});

const asA = () => client(testApp({ user: { id: USER_A_ID, email: 'auth-test-a@ficino.dev', display_name: 'A' } }));
const count = async (user: string, feed: string, idx: number) =>
  Number((await sql`SELECT COUNT(*) AS n FROM annotations WHERE user_id = ${user} AND feed_id = ${feed} AND post_index = ${idx}`)[0]!.n);

describe('annotations', () => {
  it('test_upsert_annotation_creates_row', async () => {
    const r = await asA().put(`/annotations/${seeded.feed_a}/0`, { body: 'interesting insight' });
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j).toMatchObject({ body: 'interesting insight', feed_id: seeded.feed_a, post_index: 0 });
    const [row] = await sql`SELECT body FROM annotations WHERE user_id = ${USER_A_ID} AND feed_id = ${seeded.feed_a} AND post_index = 0`;
    expect(row!.body).toBe('interesting insight');
  });

  it('test_upsert_annotation_overwrites_existing_body', async () => {
    const c = asA();
    await c.put(`/annotations/${seeded.feed_a}/4`, { body: 'first' });
    const r = await c.put(`/annotations/${seeded.feed_a}/4`, { body: 'second' });
    expect(r.status).toBe(200);
    expect((await r.json()).body).toBe('second');
    expect(await count(USER_A_ID, seeded.feed_a, 4)).toBe(1);
  });

  it('test_upsert_annotation_rejects_empty_body', async () => {
    const r = await asA().put(`/annotations/${seeded.feed_a}/0`, { body: '   ' });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ detail: 'Annotation body cannot be empty' });
  });

  it('trims the stored body', async () => {
    const r = await asA().put(`/annotations/${seeded.feed_a}/0`, { body: '  hi  ' });
    expect((await r.json()).body).toBe('hi');
  });

  it('non-integer post_index is 422', async () => {
    const r = await asA().get(`/annotations/${seeded.feed_a}/abc`);
    expect(r.status).toBe(422);
  });

  it('test_get_annotation_returns_body', async () => {
    const c = asA();
    await c.put(`/annotations/${seeded.feed_a}/1`, { body: 'my note' });
    const r = await c.get(`/annotations/${seeded.feed_a}/1`);
    expect(r.status).toBe(200);
    expect((await r.json()).body).toBe('my note');
  });

  it('test_get_missing_annotation_returns_404', async () => {
    const r = await asA().get(`/annotations/${seeded.feed_a}/999`);
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ detail: 'No annotation' });
  });

  it('test_delete_annotation_returns_204 (and audits)', async () => {
    const c = asA();
    await c.put(`/annotations/${seeded.feed_a}/0`, { body: 'gone soon' });
    const r = await c.delete(`/annotations/${seeded.feed_a}/0`);
    expect(r.status).toBe(204);
    expect(await r.text()).toBe('');
    expect(await count(USER_A_ID, seeded.feed_a, 0)).toBe(0);
    const [a] = await sql`SELECT resource_type, resource_id, metadata, status_code FROM audit_log WHERE user_id = ${USER_A_ID} AND action = 'annotation.delete'`;
    expect(a).toMatchObject({ resource_type: 'annotation', resource_id: seeded.feed_a, metadata: { post_index: 0 }, status_code: 204 });
  });

  it('test_delete_missing_annotation_returns_404', async () => {
    const r = await asA().delete(`/annotations/${seeded.feed_a}/123`);
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ detail: 'Annotation not found' });
  });

  it('test_list_annotations_scoped_to_caller', async () => {
    const c = asA();
    await c.put(`/annotations/${seeded.feed_a}/0`, { body: 'A note' });
    await sql`INSERT INTO annotations (user_id, feed_id, post_index, body) VALUES (${USER_B_ID}, ${seeded.feed_b}, 0, 'B note')`;
    const r = await c.get('/annotations');
    expect(r.status).toBe(200);
    const bodies = (await r.json()).map((a: { body: string }) => a.body);
    expect(bodies).toContain('A note');
    expect(bodies).not.toContain('B note');
  });

  it('test_get_cross_user_annotation_returns_404', async () => {
    await sql`INSERT INTO annotations (user_id, feed_id, post_index, body) VALUES (${USER_B_ID}, ${seeded.feed_b}, 0, 'B secret note')`;
    const r = await asA().get(`/annotations/${seeded.feed_b}/0`);
    expect(r.status).toBe(404);
    expect(await r.text()).not.toContain('B secret note');
  });

  it('test_delete_cross_user_annotation_returns_404', async () => {
    await sql`INSERT INTO annotations (user_id, feed_id, post_index, body) VALUES (${USER_B_ID}, ${seeded.feed_b}, 0, 'B keeps')`;
    const r = await asA().delete(`/annotations/${seeded.feed_b}/0`);
    expect(r.status).toBe(404);
    expect(await count(USER_B_ID, seeded.feed_b, 0)).toBe(1);
  });

  it('timestamps use isoformat (+00:00), not Z (C 1.3)', async () => {
    const c = asA();
    const put = await (await c.put(`/annotations/${seeded.feed_a}/0`, { body: 'x' })).json();
    const get = await (await c.get(`/annotations/${seeded.feed_a}/0`)).json();
    const list = (await (await c.get('/annotations')).json())[0];
    for (const o of [put, get, list]) {
      expect(o.created_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,6})?\+00:00$/);
      expect(o.updated_at).toMatch(/\+00:00$/);
    }
    expect(Object.keys(list)).toEqual(['id', 'feed_id', 'post_index', 'body', 'created_at', 'updated_at']);
  });

  it('requires auth', async () => {
    const r = await client(testApp({ config: { authProvider: 'basic' } })).get('/annotations');
    expect(r.status).toBe(401);
  });
});

describe('annotations: size bounds (security review)', () => {
  /** Rows written before the bound: the schema now refuses them, so the check is lifted while they are inserted. */
  async function legacy(insert: () => Promise<unknown>) {
    await sql`ALTER TABLE annotations DROP CONSTRAINT annotations_body_length`;
    try {
      await insert();
    } finally {
      await sql`ALTER TABLE annotations ADD CONSTRAINT annotations_body_length CHECK (char_length(body) <= 10000) NOT VALID`;
    }
  }

  it('a body over 10,000 code points is 422 with a readable detail, and nothing is stored', async () => {
    const r = await asA().put(`/annotations/${seeded.feed_a}/0`, { body: 'w'.repeat(10_001) });
    expect(r.status).toBe(422);
    expect(await r.json()).toEqual({ detail: 'Annotation is too long (at most 10000 characters)' });
    expect(await count(USER_A_ID, seeded.feed_a, 0)).toBe(0);
  });

  it('10,000 code points is accepted, counted as code points; surrounding whitespace does not count', async () => {
    const r = await asA().put(`/annotations/${seeded.feed_a}/0`, { body: `  ${'😀'.repeat(10_000)}\n` });
    expect(r.status).toBe(200);
    expect([...(await r.json()).body].length).toBe(10_000);
  });

  it('GET /annotations returns newest first up to a byte budget', async () => {
    await sql`
      INSERT INTO annotations (user_id, feed_id, post_index, body, updated_at)
      SELECT ${USER_A_ID}, ${seeded.feed_a}, g, repeat('w', 10000), now() - g * interval '1 second'
      FROM generate_series(1, 300) AS g`;
    const r = await asA().get('/annotations');
    const text = await r.text();
    const list = JSON.parse(text);
    expect(list).toHaveLength(Math.floor((2 * 1024 * 1024) / 10_000));
    expect(list.map((a: { post_index: number }) => a.post_index)).toEqual(list.map((_: unknown, i: number) => i + 1));
    expect(text.length).toBeLessThan(2 * 1024 * 1024 + 64 * 1024);
  });

  it('a row stored before the bound is returned cut to the cap by the list and single reads', async () => {
    await legacy(() => sql`INSERT INTO annotations (user_id, feed_id, post_index, body) VALUES (${USER_A_ID}, ${seeded.feed_a}, 3, ${'L'.repeat(50_000)})`);
    const list = await (await asA().get('/annotations')).json();
    expect(list[0].body).toBe('L'.repeat(10_000));
    const one = await (await asA().get(`/annotations/${seeded.feed_a}/3`)).json();
    expect(one.body).toBe('L'.repeat(10_000));
    // Rewriting it with an ordinary body works.
    expect((await asA().put(`/annotations/${seeded.feed_a}/3`, { body: 'short now' })).status).toBe(200);
  });
});
