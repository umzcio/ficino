// Sign-out under AUTH_PROVIDER=basic: the session cookie is HttpOnly, so only
// the server's POST /auth/logout ends the session. The app may show the signed-
// out state only after the server confirmed it (or answered 401, the session is
// already gone). A failed sign-out keeps the user signed in with a clear
// message, and stays pending: it is retried on reconnect and on the next app
// start, before any session is adopted.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, waitFor, fireEvent, act } from '@testing-library/react'

const clearOfflineData = vi.fn(async () => {})
vi.mock('../lib/workspace-download', () => ({ clearOfflineData: () => clearOfflineData() }))

type Responder = (path: string, init?: RequestInit) => unknown
let respond: Responder = () => undefined
const calls: string[] = []
vi.mock('../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../lib/api')>('../lib/api')
  return {
    ...actual,
    request: vi.fn(async (path: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${path}`)
      return respond(path, init)
    }),
    setAuthTokenGetter: vi.fn(),
  }
})

import { ApiError } from '../lib/api'
import { AuthProvider, useAuth } from './AuthContext'
import { logoutTiming, PENDING_SIGNOUT_KEY } from './serverLogout'

const LAST_USER_KEY = 'ficino:lastUserId'
const userA = { id: 'user-a', email: 'a@example.test', display_name: null }

function Probe() {
  const { user, loading, signOut, signOutError, error, signIn } = useAuth()
  return (
    <div>
      <div>{loading ? 'loading' : `user:${user?.id ?? 'none'}`}</div>
      <div data-testid="signout-error">{signOutError ?? ''}</div>
      <div data-testid="error">{error ?? ''}</div>
      <button onClick={() => { void signOut() }}>sign out</button>
      <button onClick={() => { void signIn('a@example.test', 'correct horse battery') }}>sign in</button>
    </div>
  )
}

async function mount() {
  render(<AuthProvider><Probe /></AuthProvider>)
  await waitFor(() => expect(screen.queryByText('loading')).toBeNull())
}

const offline = () => { throw new TypeError('Failed to fetch') }

/** Basic provider whose /auth/me answers with the live session until a logout succeeds. */
function basicServer(logout: (attempt: number) => unknown) {
  let sessionLive = true
  let attempt = 0
  return (path: string) => {
    if (path === '/auth/provider') return { provider: 'basic' }
    if (path === '/auth/me') {
      if (sessionLive) return userA
      throw new ApiError(401, 'Not authenticated')
    }
    if (path === '/auth/login') { sessionLive = true; return { status: 'logged_in' } }
    if (path === '/auth/logout') {
      attempt += 1
      const out = logout(attempt)
      sessionLive = false
      return out
    }
    throw new Error(`unexpected ${path}`)
  }
}

const logoutCount = () => calls.filter((c) => c === 'POST /auth/logout').length

describe('AuthProvider sign-out (basic)', () => {
  const savedDelays = logoutTiming.delaysMs
  beforeEach(() => {
    calls.length = 0
    clearOfflineData.mockClear()
    localStorage.clear()
    logoutTiming.delaysMs = [0, 0]
  })
  afterEach(() => {
    cleanup()
    logoutTiming.delaysMs = savedDelays
  })

  it('signs out when the server confirms the logout', async () => {
    respond = basicServer(() => ({ status: 'logged_out' }))
    await mount()
    fireEvent.click(screen.getByText('sign out'))
    await waitFor(() => expect(screen.getByText('user:none')).toBeTruthy())
    expect(logoutCount()).toBe(1)
    expect(clearOfflineData).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem(LAST_USER_KEY)).toBeNull()
    expect(localStorage.getItem(PENDING_SIGNOUT_KEY)).toBeNull()
    expect(screen.getByTestId('signout-error').textContent).toBe('')
  })

  it('treats a 401 from /auth/logout as signed out (the session is already gone)', async () => {
    respond = basicServer(() => { throw new ApiError(401, 'Session expired') })
    await mount()
    fireEvent.click(screen.getByText('sign out'))
    await waitFor(() => expect(screen.getByText('user:none')).toBeTruthy())
    expect(logoutCount()).toBe(1)
    expect(localStorage.getItem(PENDING_SIGNOUT_KEY)).toBeNull()
  })

  it('stays signed in with a clear message when the network is down', async () => {
    const server = basicServer(() => ({ status: 'logged_out' }))
    respond = server
    await mount()
    respond = (path) => (path === '/auth/logout' ? offline() : server(path))
    fireEvent.click(screen.getByText('sign out'))
    await waitFor(() => expect(screen.getByTestId('signout-error').textContent).toMatch(/still signed in/i))
    expect(screen.getByText('user:user-a')).toBeTruthy()
    expect(logoutCount()).toBe(3) // first try + two retries
    // The offline data is still wiped: the user asked to leave this device.
    expect(clearOfflineData).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem(PENDING_SIGNOUT_KEY)).toBe('1')
  })

  it('stays signed in with a clear message when the server answers 5xx', async () => {
    const server = basicServer(() => ({ status: 'logged_out' }))
    respond = server
    await mount()
    respond = (path) => (path === '/auth/logout' ? (() => { throw new ApiError(502, 'Bad Gateway') })() : server(path))
    fireEvent.click(screen.getByText('sign out'))
    await waitFor(() => expect(screen.getByTestId('signout-error').textContent).toMatch(/still signed in/i))
    expect(screen.getByText('user:user-a')).toBeTruthy()
    expect(logoutCount()).toBe(3)
    expect(localStorage.getItem(PENDING_SIGNOUT_KEY)).toBe('1')
  })

  it('retries a transient failure and then signs out', async () => {
    respond = basicServer((n) => { if (n === 1) throw new ApiError(503, 'Unavailable'); return { status: 'logged_out' } })
    await mount()
    fireEvent.click(screen.getByText('sign out'))
    await waitFor(() => expect(screen.getByText('user:none')).toBeTruthy())
    expect(logoutCount()).toBe(2)
    expect(localStorage.getItem(PENDING_SIGNOUT_KEY)).toBeNull()
    expect(screen.getByTestId('signout-error').textContent).toBe('')
  })

  it('re-fetches the CSRF cookie after a 403 and retries', async () => {
    respond = basicServer((n) => { if (n === 1) throw new ApiError(403, 'CSRF validation failed'); return { status: 'logged_out' } })
    await mount()
    calls.length = 0
    fireEvent.click(screen.getByText('sign out'))
    await waitFor(() => expect(screen.getByText('user:none')).toBeTruthy())
    expect(calls).toEqual(['POST /auth/logout', 'GET /auth/provider', 'POST /auth/logout'])
  })

  it('finishes a pending sign-out when the connection returns', async () => {
    const server = basicServer(() => ({ status: 'logged_out' }))
    respond = server
    await mount()
    respond = (path) => (path === '/auth/logout' ? offline() : server(path))
    fireEvent.click(screen.getByText('sign out'))
    await waitFor(() => expect(screen.getByTestId('signout-error').textContent).toMatch(/still signed in/i))
    respond = server
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await waitFor(() => expect(screen.getByText('user:none')).toBeTruthy())
    expect(localStorage.getItem(PENDING_SIGNOUT_KEY)).toBeNull()
  })

  // The finding's reproduction: sign out offline, then reload with the network back.
  it('ends a pending sign-out on the next app start before adopting the session', async () => {
    localStorage.setItem(PENDING_SIGNOUT_KEY, '1')
    respond = basicServer(() => ({ status: 'logged_out' }))
    await mount()
    expect(screen.getByText('user:none')).toBeTruthy()
    expect(calls.indexOf('POST /auth/logout')).toBeGreaterThan(-1)
    const me = calls.indexOf('GET /auth/me')
    if (me !== -1) expect(calls.indexOf('POST /auth/logout')).toBeLessThan(me)
    expect(localStorage.getItem(PENDING_SIGNOUT_KEY)).toBeNull()
  })

  it('does not adopt the session on app start while the pending sign-out still fails', async () => {
    localStorage.setItem(PENDING_SIGNOUT_KEY, '1')
    const server = basicServer(() => ({ status: 'logged_out' }))
    respond = (path) => (path === '/auth/logout' ? (() => { throw new ApiError(503, 'Unavailable') })() : server(path))
    await mount()
    expect(screen.getByText('user:none')).toBeTruthy()
    expect(calls).not.toContain('GET /auth/me')
    expect(screen.getByTestId('error').textContent).toMatch(/sign(ing)? out/i)
    expect(localStorage.getItem(PENDING_SIGNOUT_KEY)).toBe('1')
  })

  it('a new sign-in clears a pending sign-out', async () => {
    localStorage.setItem(PENDING_SIGNOUT_KEY, '1')
    const server = basicServer(() => ({ status: 'logged_out' }))
    respond = (path) => (path === '/auth/logout' ? offline() : server(path))
    await mount()
    expect(screen.getByText('user:none')).toBeTruthy()
    fireEvent.click(screen.getByText('sign in'))
    await waitFor(() => expect(screen.getByText('user:user-a')).toBeTruthy())
    expect(localStorage.getItem(PENDING_SIGNOUT_KEY)).toBeNull()
  })

  it('still records and enforces the sign-out when localStorage is blocked', async () => {
    const server = basicServer(() => ({ status: 'logged_out' }))
    respond = server
    await mount()
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    try {
      respond = (path) => (path === '/auth/logout' ? offline() : server(path))
      fireEvent.click(screen.getByText('sign out'))
      await waitFor(() => expect(screen.getByTestId('signout-error').textContent).toMatch(/still signed in/i))
      expect(screen.getByText('user:user-a')).toBeTruthy()
    } finally {
      set.mockRestore()
    }
  })
})

describe('AuthProvider sign-out (none)', () => {
  beforeEach(() => {
    calls.length = 0
    localStorage.clear()
  })
  afterEach(() => cleanup())

  it('ignores a stored pending sign-out and never calls /auth/logout', async () => {
    localStorage.setItem(PENDING_SIGNOUT_KEY, '1')
    respond = (path) => {
      if (path === '/auth/provider') return { provider: 'none' }
      throw new Error(`unexpected ${path}`)
    }
    await mount()
    expect(screen.getByText('user:00000000-0000-0000-0000-000000000000')).toBeTruthy()
    expect(calls).toEqual(['GET /auth/provider'])
  })
})
