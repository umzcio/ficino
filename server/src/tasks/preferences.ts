// Port of worker/tasks/preference_tasks.py.
import type { Sql } from '../db/sql.js';
import type { JobContext } from '../jobs/context.js';
import { STUB_USER_ID } from '../shared/constants.js';
import { MAX_LIKE_LABEL_CHARS, PREFERENCE_LIKES } from '../shared/inputLimits.js';
import { MAX_CITE_CHARS, MAX_TITLE_CHARS } from '../shared/cite.js';
import { pyRound } from '../shared/pystr.js';
import type { WorkerDeps } from '../worker/handlers.js';

/** Minimum likes before preferences kick in. */
export const MIN_LIKES_THRESHOLD = 5;
/** Extra weight an annotated like gets. */
export const ANNOTATION_BOOST = 2.0;

export type Preferences = {
  persona_weights: Record<string, number>;
  post_type_weights: Record<string, number>;
  category_weights: Record<string, number>;
  liked_paper_titles: string[];
  total_likes: number;
  has_signal: boolean;
};

/** Counts to weights summing to 1.0; Map keeps Python's first-seen key order (and any key spelling). */
function normalize(counts: Map<string, number>): Record<string, number> {
  let total = 0;
  for (const v of counts.values()) total += v;
  if (total === 0) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of counts) out[k] = pyRound(v / total, 4);
  return out;
}

function bump(m: Map<string, number>, key: string | null, w: number): void {
  if (key) m.set(key, (m.get(key) ?? 0) + w);
}

export async function computePreferences(
  data: { user_id?: string | null },
  ctx: JobContext,
  deps: WorkerDeps,
): Promise<Preferences> {
  const { sql } = deps;
  const uid = data.user_id || STUB_USER_ID;
  const log = deps.logger.child({ user_id: uid });

  // Deliberate change 38: the PREFERENCE_LIKES most recent likes, oldest first, each label cut to its cap (a row
  // stored before the cap may be longer), so the job's memory and the stored weights are bounded. total_likes still
  // counts every like.
  const likes = await sql<
    { feed_id: string; post_index: number; persona_key: string | null; post_type: string | null; category: string | null }[]
  >`
    SELECT feed_id, post_index, persona_key, post_type, category FROM (
      SELECT ul.id, ul.feed_id, ul.post_index, left(ul.persona_key, ${MAX_LIKE_LABEL_CHARS}) AS persona_key,
             left(ul.post_type, ${MAX_LIKE_LABEL_CHARS}) AS post_type,
             left(ul.category, ${MAX_LIKE_LABEL_CHARS}) AS category, ul.liked_at
      FROM user_likes ul
      WHERE ul.user_id = ${uid}
      ORDER BY ul.liked_at DESC NULLS LAST, ul.id DESC
      LIMIT ${PREFERENCE_LIKES}
    ) recent
    ORDER BY liked_at ASC NULLS FIRST, id ASC`;
  const [{ n: total }] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM user_likes WHERE user_id = ${uid}`;
  if (total < MIN_LIKES_THRESHOLD) {
    const preferences: Preferences = {
      persona_weights: {},
      post_type_weights: {},
      category_weights: {},
      liked_paper_titles: [],
      total_likes: total,
      has_signal: false,
    };
    await storePreferences(sql, uid, preferences);
    log.info({ total_likes: total, has_signal: false }, 'preferences_computed');
    return preferences;
  }

  const annotated = new Set<string>();
  // Only the annotations of the likes weighed above are looked up.
  const annotationRows = await sql<{ feed_id: string; post_index: number }[]>`
    SELECT DISTINCT a.feed_id, a.post_index FROM annotations a
    WHERE a.user_id = ${uid} AND (a.feed_id, a.post_index) IN (
      SELECT ul.feed_id, ul.post_index FROM user_likes ul
      WHERE ul.user_id = ${uid}
      ORDER BY ul.liked_at DESC NULLS LAST, ul.id DESC
      LIMIT ${PREFERENCE_LIKES})`;
  for (const row of annotationRows) annotated.add(`${String(row.feed_id)}|${row.post_index}`);

  const personaCounts = new Map<string, number>();
  const typeCounts = new Map<string, number>();
  const categoryCounts = new Map<string, number>();
  for (const like of likes) {
    const weight = annotated.has(`${String(like.feed_id)}|${like.post_index}`) ? ANNOTATION_BOOST : 1.0;
    bump(personaCounts, like.persona_key, weight);
    bump(typeCounts, like.post_type, weight);
    bump(categoryCounts, like.category, weight);
  }

  const persona_weights = normalize(personaCounts);
  const post_type_weights = normalize(typeCounts);
  const category_weights = normalize(categoryCounts);
  const liked_paper_titles = await getLikedPaperTitles(sql, uid);

  const preferences: Preferences = {
    persona_weights,
    post_type_weights,
    category_weights,
    liked_paper_titles,
    total_likes: total,
    has_signal: true,
  };
  await storePreferences(sql, uid, preferences);
  log.info(
    { total_likes: total, personas: persona_weights, types: post_type_weights, categories: category_weights, liked_papers: liked_paper_titles.length },
    'preferences_computed',
  );
  return preferences;
}

/**
 * Unique paper_ref values and sources[*].paper_title values of liked posts, extracted in SQL: the posts of the
 * PREFERENCE_LIKES most recent likes, each value cut to the cap new posts are written with (deliberate change 38).
 */
async function getLikedPaperTitles(sql: Sql, userId: string): Promise<string[]> {
  const rows = await sql<{ ref: string | null; title: string | null }[]>`
    WITH recent_likes AS (
      SELECT feed_id, post_index FROM user_likes
      WHERE user_id = ${userId}
      ORDER BY liked_at DESC NULLS LAST, id DESC
      LIMIT ${PREFERENCE_LIKES}
    ), liked_posts AS (
      SELECT f.posts->ul.post_index AS post
      FROM recent_likes ul
      JOIN feeds f ON f.id = ul.feed_id
      WHERE ul.post_index >= 0
        AND ul.post_index < jsonb_array_length(f.posts)
    )
    SELECT left(post->>'paper_ref', ${MAX_CITE_CHARS}) AS ref,
           left(src->>'paper_title', ${MAX_TITLE_CHARS}) AS title
    FROM liked_posts
    LEFT JOIN LATERAL jsonb_array_elements(
      COALESCE(post->'sources', '[]'::jsonb)
    ) AS src ON true`;
  const titles = new Set<string>();
  for (const row of rows) {
    if (row.ref) titles.add(row.ref);
    if (row.title) titles.add(row.title);
  }
  return [...titles];
}

/** Writes only the `preferences` key so a concurrent PUT /settings is not clobbered. */
async function storePreferences(sql: Sql, userId: string, preferences: Preferences): Promise<void> {
  await sql`
    INSERT INTO user_settings (user_id, settings, updated_at)
    VALUES (${userId}, jsonb_build_object('preferences', ${sql.json(preferences as never)}::jsonb), NOW())
    ON CONFLICT (user_id) DO UPDATE
      SET settings = jsonb_set(
            COALESCE(user_settings.settings, '{}'::jsonb),
            ARRAY['preferences'],
            ${sql.json(preferences as never)}::jsonb,
            true
          ),
          updated_at = NOW()`;
}
