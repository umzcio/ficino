// The service worker's runtime-cache routes (used by vite.config.ts) and the list of caches they write, which
// clearOfflineData() deletes at sign-out, at a detected session end and when a different user is adopted.
//
// Each route matches by origin and path only. Workbox tests a RegExp against the whole URL (query string and fragment
// included) and, for a same-origin request, accepts a match anywhere in it, so an unanchored pattern also matched an
// API URL with an avatar- or figure-shaped query. The matchers below read `url.pathname` (or `url.origin`) instead.
// Only the signed figure images are cached from the API; every other API response stays out of Cache Storage.

export const PERSONA_AVATARS_CACHE = 'persona-avatars'
export const FIGURE_IMAGES_CACHE = 'figure-images'
export const FONT_STYLESHEETS_CACHE = 'google-fonts-stylesheets'
export const FONT_FILES_CACHE = 'google-fonts-webfonts'

/** Every runtime cache. The precache (`workbox-precache-*`, the app shell) is not one of them. */
export const RUNTIME_CACHES: readonly string[] = [
  PERSONA_AVATARS_CACHE,
  FIGURE_IMAGES_CACHE,
  FONT_STYLESHEETS_CACHE,
  FONT_FILES_CACHE,
]

export interface RouteMatchContext {
  url: URL
  sameOrigin: boolean
}

export type RouteMatcher = (ctx: RouteMatchContext) => boolean

const DAY = 24 * 60 * 60

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
}

/**
 * A matcher whose whole condition is in its own source. Workbox writes each urlPattern into the generated service
 * worker with toString(), so a closure would lose the values it captured.
 */
function matcher(condition: string): RouteMatcher {
  return new Function('ctx', `return ${condition}`) as RouteMatcher
}

/** Same-origin requests whose path matches `pathRe` (anchored at both ends by the caller). */
function sameOriginPath(pathRe: string): RouteMatcher {
  return matcher(`ctx.sameOrigin === true && /${pathRe}/.test(ctx.url.pathname)`)
}

/** Requests to exactly `origin` whose path matches `pathRe`. */
function originPath(origin: string, pathRe: string): RouteMatcher {
  return matcher(`ctx.url.origin === ${JSON.stringify(origin)} && /${pathRe}/.test(ctx.url.pathname)`)
}

/** Workbox runtimeCaching entries for an app served under `base` (`/ficino/` or `/`). */
export function runtimeCaching(base: string) {
  const b = escapeRe(base)
  return [
    {
      // The static avatars shipped in public/personas, one file name deep.
      urlPattern: sameOriginPath(`^${b}personas\\/[A-Za-z0-9_-]+\\.png$`),
      handler: 'CacheFirst' as const,
      options: {
        cacheName: PERSONA_AVATARS_CACHE,
        expiration: { maxEntries: 50, maxAgeSeconds: 30 * DAY },
      },
    },
    {
      // Signed figure images, /api/figures/<paper id>/<figure id>. They are the user's data, so sign-out deletes this
      // cache. 200 entries was the LRU ceiling and caused silent eviction once a user's corpus crossed ~20 papers ×
      // 10 figures; 1000 is ~10× typical corpus size and still well under the browser's per-origin quota (~50 MB of
      // JPEGs at ~100 KB each).
      urlPattern: sameOriginPath(`^${b}api\\/figures\\/[A-Za-z0-9_-]+\\/[A-Za-z0-9_-]+$`),
      handler: 'CacheFirst' as const,
      options: {
        cacheName: FIGURE_IMAGES_CACHE,
        expiration: { maxEntries: 1000, maxAgeSeconds: 30 * DAY },
      },
    },
    {
      urlPattern: originPath('https://fonts.googleapis.com', '^\\/css2?$'),
      handler: 'StaleWhileRevalidate' as const,
      options: {
        cacheName: FONT_STYLESHEETS_CACHE,
      },
    },
    {
      urlPattern: originPath('https://fonts.gstatic.com', '^\\/s\\/'),
      handler: 'CacheFirst' as const,
      options: {
        cacheName: FONT_FILES_CACHE,
        expiration: { maxEntries: 10, maxAgeSeconds: 365 * DAY },
      },
    },
  ]
}
