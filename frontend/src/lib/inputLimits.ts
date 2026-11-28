// Bounds the server enforces on what the user types (security review, deliberate change 38). The inputs below use
// them as `maxLength`, which counts UTF-16 units: never more code points than the server's code-point limits.

/** Longest note on a post. */
export const ANNOTATION_MAX_CHARS = 10000

/** Longest display name or handle in Settings > Account. */
export const PROFILE_FIELD_MAX_CHARS = 100
