import { request, ApiError } from '../lib/api'
import { safeLocal } from '../lib/safeLocal'

// Basic-auth sign-out. The session cookie is HttpOnly, so client code cannot
// remove it: only the server's POST /auth/logout ends the session. A sign-out
// therefore counts as done only when the server confirmed it, or answered 401
// (the session is already invalid).

/** Waits between logout attempts; a test may shorten them. */
export const logoutTiming: { delaysMs: number[] } = { delaysMs: [300, 1000] }

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * POST /auth/logout, retried once per entry of `logoutTiming.delaysMs`.
 * True when the session is over on the server; false when it may still be live
 * (offline, a 5xx during a restart, a refused CSRF check, a dropped connection).
 */
export async function endServerSession(): Promise<boolean> {
  const delays = logoutTiming.delaysMs
  for (let attempt = 0; ; attempt++) {
    try {
      await request('/auth/logout', { method: 'POST' })
      return true
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return true
      if (attempt >= delays.length) return false
      // A 403 is the CSRF check: the JS-readable token cookie is missing or
      // stale. Any GET has the server set a fresh one before the retry.
      if (err instanceof ApiError && err.status === 403) {
        try { await request('/auth/provider') } catch { /* the retry reports */ }
      }
      await sleep(delays[attempt])
    }
  }
}

// A sign-out the server has not confirmed yet. Remembered (best-effort: the
// origin's localStorage may be full or blocked) so the next app start ends the
// session before adopting it. The in-memory state in AuthContext covers the
// running tab when the write fails.
export const PENDING_SIGNOUT_KEY = 'ficino:pendingSignOut'

export const pendingSignOut = {
  mark(): void { safeLocal.set(PENDING_SIGNOUT_KEY, '1') },
  clear(): void { safeLocal.remove(PENDING_SIGNOUT_KEY) },
  isSet(): boolean { return safeLocal.get(PENDING_SIGNOUT_KEY) !== null },
}
