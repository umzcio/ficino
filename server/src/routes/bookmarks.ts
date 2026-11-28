import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app.js';
import { requireUser } from '../auth/currentUser.js';
import { recordAudit } from '../audit.js';
import { toPydanticIso } from '../db/time.js';
import { HttpError } from '../http/errors.js';
import { body, params, query, pyInt } from '../http/validate.js';
import { LIMITS } from '../shared/constants.js';
import { BOOKMARKS_LIST_BYTES, MAX_BOOKMARK_SNAPSHOT_BYTES } from '../shared/inputLimits.js';

const createSchema = z.object({
  feed_id: z.string(),
  post_index: z.number().int(),
  message_index: z.number().int().default(-1),
  post_snapshot: z.record(z.string(), z.unknown()),
});
const tooLarge = () => new HttpError(413, 'Bookmarked post is too large');

const byPostParams = z.object({ feed_id: z.string(), post_index: pyInt });
const byPostQuery = z.object({ message_index: pyInt.default(-1) });

export function bookmarksRoutes(): Hono<AppEnv> {
  const r = new Hono<AppEnv>();
  r.use('*', requireUser);

  r.get('/', async (c) => {
    const { sql } = c.var.deps;
    // Newest first, rows stored over the snapshot cap (before it existed) left out, and only as many rows as fit
    // BOOKMARKS_LIST_BYTES of snapshot text: what one request reads and sends is bounded whatever is stored.
    // The window runs over ids and sizes only, so oversized snapshots are never read into the result.
    const rows = await sql`
      SELECT b.id, b.feed_id, b.post_index, b.message_index, b.post_snapshot, b.bookmarked_at
      FROM (
        SELECT id, bookmarked_at, sum(size) OVER (ORDER BY bookmarked_at DESC, id) AS running
        FROM (
          SELECT id, bookmarked_at, octet_length(post_snapshot::text) AS size
          FROM bookmarks WHERE user_id = ${c.var.user.id}
        ) sized
        WHERE size <= ${MAX_BOOKMARK_SNAPSHOT_BYTES}
        ORDER BY bookmarked_at DESC, id
        LIMIT ${LIMITS.LIBRARY}
      ) budgeted
      JOIN bookmarks b ON b.id = budgeted.id
      WHERE budgeted.running <= ${BOOKMARKS_LIST_BYTES}
      ORDER BY budgeted.bookmarked_at DESC, budgeted.id`;
    return c.json(
      rows.map((x) => ({
        id: String(x.id),
        feed_id: String(x.feed_id),
        post_index: x.post_index,
        message_index: x.message_index,
        post: x.post_snapshot,
        bookmarked_at: toPydanticIso(x.bookmarked_at),
      })),
    );
  });

  r.post('/', body(createSchema), async (c) => {
    const { sql, logger } = c.var.deps;
    const userId = c.var.user.id;
    const b = c.req.valid('json');
    // Cheap first check on the compact JSON; the column's check (the stored text's size) decides at the cap.
    if (Buffer.byteLength(JSON.stringify(b.post_snapshot)) > MAX_BOOKMARK_SNAPSHOT_BYTES) throw tooLarge();
    const [owner] = await sql`SELECT 1 FROM feeds WHERE id = ${b.feed_id} AND user_id = ${userId}`;
    if (!owner) throw new HttpError(404, 'Feed not found');

    let row: Record<string, any> | undefined;
    try {
      [row] = await sql`
        INSERT INTO bookmarks (user_id, feed_id, post_index, message_index, post_snapshot)
        VALUES (${userId}, ${b.feed_id}, ${b.post_index}, ${b.message_index}, ${sql.json(b.post_snapshot as never)})
        ON CONFLICT (user_id, feed_id, post_index, message_index) DO NOTHING
        RETURNING id`;
    } catch (e) {
      const err = e as { code?: string; constraint_name?: string };
      if (err.code === '23514' && err.constraint_name === 'bookmarks_snapshot_size') throw tooLarge();
      throw e;
    }
    if (row) {
      logger.info({ feed_id: b.feed_id, post_index: b.post_index, message_index: b.message_index }, 'bookmark_created');
      return c.json({ id: String(row.id), status: 'created' }, 201);
    }
    const [existing] = await sql`
      SELECT id FROM bookmarks
      WHERE user_id = ${userId} AND feed_id = ${b.feed_id} AND post_index = ${b.post_index}
        AND message_index = ${b.message_index}`;
    return c.json({ id: String(existing!.id), status: 'already_bookmarked' }, 201);
  });

  // Registered before DELETE /:bookmark_id so the 4-segment path is unambiguous.
  r.delete('/post/:feed_id/:post_index', params(byPostParams), query(byPostQuery), async (c) => {
    const { sql } = c.var.deps;
    const { feed_id, post_index } = c.req.valid('param');
    const { message_index } = c.req.valid('query');
    // Intentionally idempotent: a toggle-off on an absent bookmark is a no-op success.
    await sql`
      DELETE FROM bookmarks
      WHERE user_id = ${c.var.user.id} AND feed_id = ${feed_id} AND post_index = ${post_index}
        AND message_index = ${message_index}`;
    await recordAudit(c, {
      action: 'bookmark.delete',
      resourceType: 'bookmark',
      metadata: { feed_id, post_index, message_index },
      statusCode: 204,
    });
    return c.body(null, 204);
  });

  r.delete('/:bookmark_id', async (c) => {
    const { sql, logger } = c.var.deps;
    const bookmarkId = c.req.param('bookmark_id');
    const res = await sql`DELETE FROM bookmarks WHERE id = ${bookmarkId} AND user_id = ${c.var.user.id}`;
    if (res.count === 0) throw new HttpError(404, 'Bookmark not found');
    logger.info({ bookmark_id: bookmarkId }, 'bookmark_deleted');
    await recordAudit(c, {
      action: 'bookmark.delete',
      resourceType: 'bookmark',
      resourceId: bookmarkId,
      statusCode: 204,
    });
    return c.body(null, 204);
  });

  return r;
}
