// The service worker's runtime-cache routes (vite.config.ts) match by origin and path only. A query string or a
// fragment never makes a URL match, and no API response other than a signed figure image is cached.
import { describe, it, expect } from 'vitest'
import { RUNTIME_CACHES, runtimeCaching, type RouteMatcher } from './swRoutes'

const APP = 'https://app.example.invalid'

/** Workbox writes each matcher into the generated service worker with toString(); test that copy, not the closure. */
function serialized(m: RouteMatcher): RouteMatcher {
  return (0, eval)(`(${m.toString()})`) as RouteMatcher
}

function routes(base: string) {
  return runtimeCaching(base).map(r => ({ name: r.options.cacheName, match: serialized(r.urlPattern) }))
}

function cachedBy(base: string, href: string, sameOrigin = new URL(href).origin === APP): string[] {
  const url = new URL(href)
  return routes(base).filter(r => r.match({ url, sameOrigin })).map(r => r.name)
}

const ID = '0b6f9c6e-4a5e-4d7b-9a51-2f3c1d0e9b11'
const ID2 = '7d1c2b3a-1111-4222-8333-944455566677'

describe('runtimeCaching routes', () => {
  it('caches the static persona avatars and the signed figure images', () => {
    expect(cachedBy('/ficino/', `${APP}/ficino/personas/stats_nerd.png`)).toEqual(['persona-avatars'])
    expect(cachedBy('/ficino/', `${APP}/ficino/api/figures/${ID}/${ID2}?token=t`)).toEqual(['figure-images'])
    expect(cachedBy('/', `${APP}/personas/host1.png`)).toEqual(['persona-avatars'])
    expect(cachedBy('/', `${APP}/api/figures/${ID}/${ID2}?token=t`)).toEqual(['figure-images'])
  })

  it('an API URL with an avatar- or figure-shaped query or fragment is not cached', () => {
    for (const base of ['/ficino/', '/']) {
      for (const path of ['bookmarks', 'feed/', 'feed', 'auth/me', 'settings', 'user-posts', 'audit']) {
        for (const suffix of [
          `?x=${base}personas/a.png`,
          `?x=/a${base}personas/a.png`,
          `#${base}personas/a.png`,
          `?x=${base}api/figures/${ID}/${ID2}`,
          `?${base}api/figures/`,
          `#${base}api/figures/${ID}/${ID2}`,
        ]) {
          const href = `${APP}${base}api/${path}${suffix}`
          expect(cachedBy(base, href), href).toEqual([])
        }
      }
    }
  })

  it('nothing else under the API base is cached, persona routes and odd figure paths included', () => {
    for (const href of [
      `${APP}/ficino/api/personas/skeptic.png`,
      `${APP}/ficino/api/personas/skeptic/replies`,
      `${APP}/ficino/api/figures/`,
      `${APP}/ficino/api/figures/${ID}`,
      `${APP}/ficino/api/figures/${ID}/${ID2}/extra`,
      `${APP}/ficino/api/figures/${ID}/..%2F..%2Fbookmarks`,
      `${APP}/ficino/personas/../api/bookmarks.png`,
      `${APP}/ficino/personas/a%2F..%2F..%2Fapi%2Fbookmarks.png`,
      `${APP}/ficino/personas/sub/a.png`,
      `${APP}/ficino/personas/a.png/x`,
      `${APP}/other/ficino/personas/a.png`,
      `${APP}/other/ficino/api/figures/${ID}/${ID2}`,
    ]) {
      expect(cachedBy('/ficino/', href), href).toEqual([])
    }
  })

  it('same-origin routes never match another origin', () => {
    expect(cachedBy('/ficino/', 'https://other.example.invalid/ficino/personas/a.png', false)).toEqual([])
    expect(cachedBy('/ficino/', `https://other.example.invalid/ficino/api/figures/${ID}/${ID2}`, false)).toEqual([])
  })

  it('the font routes match only their exact origins', () => {
    expect(cachedBy('/ficino/', 'https://fonts.googleapis.com/css2?family=X&display=swap', false))
      .toEqual(['google-fonts-stylesheets'])
    expect(cachedBy('/ficino/', 'https://fonts.gstatic.com/s/x/v1/a.woff2', false)).toEqual(['google-fonts-webfonts'])
    for (const href of [
      'https://fonts.googleapis.com.example.invalid/css2',
      'https://fonts.gstatic.com.example.invalid/s/a.woff2',
      'http://fonts.googleapis.com/css2',
      `${APP}/ficino/api/bookmarks?u=https://fonts.gstatic.com/s/a.woff2`,
    ]) {
      expect(cachedBy('/ficino/', href), href).toEqual([])
    }
  })

  it('a base with regex characters is matched literally', () => {
    expect(cachedBy('/a.b/', `${APP}/a.b/personas/x.png`)).toEqual(['persona-avatars'])
    expect(cachedBy('/a.b/', `${APP}/aXb/personas/x.png`)).toEqual([])
  })

  it('RUNTIME_CACHES names every runtime cache, and no route writes to the precache', () => {
    const names = runtimeCaching('/ficino/').map(r => r.options.cacheName)
    expect([...names].sort()).toEqual([...RUNTIME_CACHES].sort())
    expect(names.some(n => n.startsWith('workbox-precache'))).toBe(false)
  })
})
