-- Bounds on user-supplied values that list routes and the worker replay (security review, deliberate change 38).

-- A name as the upload route now stores it: control and line-breaking characters as spaces, and a name over n code
-- points cut to n, keeping a `.pdf` extension (any case) as its last four code points.
CREATE FUNCTION pg_temp.ficino_clip_name(t text, n int) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN char_length(c) <= n THEN c
    WHEN lower(right(c, 4)) = '.pdf' THEN left(c, n - 4) || right(c, 4)
    ELSE left(c, n)
  END
  FROM (SELECT regexp_replace(t, '[\x01-\x1f\x7f-\x9f\u2028\u2029]', ' ', 'g') AS c) s
$$;

-- A post `sources` list with every string `paper_title` over n code points cut as above (other elements unchanged).
CREATE FUNCTION pg_temp.ficino_clip_sources(s jsonb, n int) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN jsonb_typeof(s) IS DISTINCT FROM 'array' THEN s ELSE COALESCE((
    SELECT jsonb_agg(
      CASE WHEN jsonb_typeof(e -> 'paper_title') = 'string' AND char_length(e ->> 'paper_title') > n
        THEN jsonb_set(e, '{paper_title}', to_jsonb(pg_temp.ficino_clip_name(e ->> 'paper_title', n)))
        ELSE e END
      ORDER BY i)
    FROM jsonb_array_elements(s) WITH ORDINALITY AS x(e, i)), '[]'::jsonb) END
$$;

-- papers.filename: one line of at most 255 code points, enforced by the column from now on.
UPDATE papers SET filename = pg_temp.ficino_clip_name(filename, 255)
  WHERE char_length(filename) > 255 OR filename ~ '[\x01-\x1f\x7f-\x9f\u2028\u2029]';
ALTER TABLE papers ADD CONSTRAINT papers_filename_length CHECK (char_length(filename) <= 255);

-- Copies of an oversized file name: the audit row of a deleted paper, alert text, and post sources. Titles are
-- stored at 300 code points or fewer, so only a copied file name is over that.
UPDATE audit_log
  SET metadata = jsonb_set(metadata, '{filename}', to_jsonb(pg_temp.ficino_clip_name(metadata ->> 'filename', 255)))
  WHERE jsonb_typeof(metadata -> 'filename') = 'string' AND char_length(metadata ->> 'filename') > 255;

UPDATE alerts SET
  body = CASE WHEN char_length(body) > 2000 THEN left(body, 1999) || '…' ELSE body END,
  metadata = CASE WHEN jsonb_typeof(metadata) = 'object' THEN (
    SELECT COALESCE(jsonb_object_agg(k, CASE
      WHEN k LIKE '%title' AND jsonb_typeof(v) = 'string' AND char_length(v #>> '{}') > 300
        THEN to_jsonb(pg_temp.ficino_clip_name(v #>> '{}', 300))
      ELSE v END), '{}'::jsonb)
    FROM jsonb_each(metadata) AS m(k, v)) ELSE metadata END
  WHERE char_length(body) > 2000
     OR (jsonb_typeof(metadata) = 'object' AND EXISTS (
       SELECT 1 FROM jsonb_each(metadata) AS m(k, v)
       WHERE k LIKE '%title' AND jsonb_typeof(v) = 'string' AND char_length(v #>> '{}') > 300));

UPDATE feeds SET posts = (
    SELECT jsonb_agg(
      CASE WHEN jsonb_typeof(p -> 'sources') = 'array'
        THEN jsonb_set(p, '{sources}', pg_temp.ficino_clip_sources(p -> 'sources', 300))
        ELSE p END
      ORDER BY i)
    FROM jsonb_array_elements(posts) WITH ORDINALITY AS x(p, i))
  WHERE jsonb_typeof(posts) = 'array' AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(posts) AS p,
      jsonb_array_elements(CASE WHEN jsonb_typeof(p -> 'sources') = 'array' THEN p -> 'sources' ELSE '[]'::jsonb END) AS e
    WHERE jsonb_typeof(e -> 'paper_title') = 'string' AND char_length(e ->> 'paper_title') > 300);

UPDATE user_posts SET sources = pg_temp.ficino_clip_sources(sources, 300)
  WHERE jsonb_typeof(sources) = 'array' AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(sources) AS e
    WHERE jsonb_typeof(e -> 'paper_title') = 'string' AND char_length(e ->> 'paper_title') > 300);

-- New annotations and bookmarks are bounded (the routes check first and answer 4xx); rows stored before are left as
-- they are (NOT VALID), and the list routes bound what they read from them.
ALTER TABLE annotations ADD CONSTRAINT annotations_body_length CHECK (char_length(body) <= 10000) NOT VALID;
ALTER TABLE bookmarks ADD CONSTRAINT bookmarks_snapshot_size
  CHECK (octet_length(post_snapshot::text) <= 131072) NOT VALID;

DROP FUNCTION pg_temp.ficino_clip_sources(jsonb, int);
DROP FUNCTION pg_temp.ficino_clip_name(text, int);
