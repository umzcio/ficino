// clearOfflineData() runs at sign-out, at a detected session end and when a different user is adopted. It must
// drop every service worker runtime cache (a CacheFirst copy is served without the server's session, owner or
// token checks), and keep only the precache (the app shell).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const cleared: string[] = []
const fakeDb = {
  transaction: (name: string) => ({
    store: { clear: async () => { cleared.push(name) } },
    done: Promise.resolve(),
  }),
}
const getDB = vi.fn(async () => fakeDb)
vi.mock('./offline-db', () => ({ getDB: () => getDB() }))

import { clearOfflineData, collectFigureUrls } from './workspace-download'
import { RUNTIME_CACHES } from './swRoutes'
import type { Feed, FeedPost } from '../types'

describe('collectFigureUrls', () => {
  const feed = (posts: Partial<FeedPost>[]) => ({ id: 'f', posts }) as unknown as Feed

  it('keeps only server-signed figure paths, under the API base', () => {
    const urls = collectFigureUrls([
      feed([
        { post_type: 'figure', figure_url: '/figures/p/f?token=t' },
        { post_type: 'figure', figure_url: 'https://example.invalid/x.png' },
        { post_type: 'figure', figure_url: '//example.invalid/x.png' },
        { post_type: 'post' },
      ]),
    ])
    expect(urls).toEqual(['/ficino/api/figures/p/f?token=t'])
  })
})

describe('clearOfflineData', () => {
  beforeEach(() => {
    cleared.length = 0
    getDB.mockClear()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('deletes every runtime cache and keeps the precache', async () => {
    const del = vi.fn(async () => true)
    vi.stubGlobal('caches', { delete: del })
    await clearOfflineData()
    const names = del.mock.calls.map(c => String((c as unknown[])[0]))
    for (const name of ['figure-images', 'persona-avatars', 'google-fonts-stylesheets', 'google-fonts-webfonts']) {
      expect(names).toContain(name)
    }
    expect([...names].sort()).toEqual([...RUNTIME_CACHES].sort())
    expect(names.some(n => n.startsWith('workbox-precache'))).toBe(false)
    expect(cleared).toContain('bookmarks')
    expect(cleared).toContain('feeds')
  })

  it('one cache that fails to delete does not stop the others', async () => {
    const del = vi.fn(async (name: string) => {
      if (name === 'persona-avatars') throw new Error('denied')
      return true
    })
    vi.stubGlobal('caches', { delete: del })
    await clearOfflineData()
    expect(del).toHaveBeenCalledWith('figure-images')
    expect(del).toHaveBeenCalledWith('google-fonts-webfonts')
    expect(cleared).toContain('bookmarks')
  })

  it('still clears IndexedDB when Cache Storage is missing or throws', async () => {
    vi.stubGlobal('caches', { delete: vi.fn(async () => { throw new Error('denied') }) })
    await clearOfflineData()
    expect(cleared).toContain('bookmarks')

    cleared.length = 0
    vi.stubGlobal('caches', undefined)
    await clearOfflineData()
    expect(cleared).toContain('bookmarks')
  })

  it('still deletes the runtime caches when IndexedDB fails', async () => {
    const del = vi.fn(async () => true)
    vi.stubGlobal('caches', { delete: del })
    getDB.mockRejectedValueOnce(new Error('no indexedDB'))
    await expect(clearOfflineData()).rejects.toThrow('no indexedDB')
    expect(del).toHaveBeenCalledWith('figure-images')
  })
})
