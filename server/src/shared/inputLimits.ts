// Bounds on what a user stores through the annotation, bookmark and like routes, and on what the list routes and the
// preference job read back (security review, deliberate change 38). Each is far above ordinary use.

/** Longest annotation, in code points. `annotations.body` enforces it for new rows too. */
export const MAX_ANNOTATION_CHARS = 10_000;

/** Largest bookmark snapshot: bytes of the stored `jsonb` as text. `bookmarks.post_snapshot` enforces it too. */
export const MAX_BOOKMARK_SNAPSHOT_BYTES = 131_072;

/** Longest like label (`persona_key`, `post_type`, `category`), in code points. */
export const MAX_LIKE_LABEL_CHARS = 64;

/** Bytes of annotation text one `GET /annotations` returns at most (newest first; older rows past it are left out). */
export const ANNOTATIONS_LIST_BYTES = 2 * 1024 * 1024;

/** Bytes of bookmark snapshots one `GET /bookmarks` returns at most (newest first; older rows past it are left out). */
export const BOOKMARKS_LIST_BYTES = 8 * 1024 * 1024;

/** Most recent likes the preference job weighs. */
export const PREFERENCE_LIKES = 1000;
