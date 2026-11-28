import { createContext, useContext, useState, useEffect, useCallback, useRef, type ReactNode } from 'react'
import { claimOfflineData, releaseOfflineData } from '../lib/offline-owner'
import { setAuthTokenGetter, request, ApiError, getApiErrorDetail } from '../lib/api'
import { endServerSession, pendingSignOut } from './serverLogout'

const SIGN_OUT_FAILED =
  'Sign-out did not finish: the server could not be reached. You are still signed in on this browser. ' +
  'Sign-out is retried when the connection returns and when the app next opens; you can also try again now.'
const SIGN_OUT_PENDING_AT_START =
  'Could not finish signing out the previous session on this browser. Check your connection and reload.'

// Holds the current Supabase access token so api.ts can attach it to the
// Authorization header synchronously on every request. Refreshed below by
// onAuthStateChange whenever Supabase rotates the token (every ~1 hour).
let _currentAccessToken: string | null = null

export interface AuthUser {
  id: string
  email: string
  display_name: string | null
}

interface AuthContextValue {
  user: AuthUser | null
  loading: boolean
  provider: 'none' | 'basic' | 'supabase'
  // True on the hosted/SaaS deployment. Signals to the UI that LLM
  // provider + API-key controls should be hidden — the operator's
  // env config is the source of truth on public installs.
  publicDeployment: boolean
  // True right after the user clicks a Supabase password-recovery email
  // link. While this is on the login page should show a "set new
  // password" form rather than logging the user into the app.
  passwordRecovery: boolean
  // Each auth-endpoint method accepts an optional captchaToken so the
  // caller can route a Cloudflare Turnstile token through to Supabase's
  // options.captchaToken — required when Supabase → Auth → Attack
  // Protection → Captcha is enabled. Basic-auth / none providers ignore
  // it; the parameter is plumbed through uniformly.
  signIn: (email: string, password: string, captchaToken?: string) => Promise<void>
  // Returns needsConfirmation=true when Supabase requires the user to
  // verify their email before the session is established. The caller
  // advances to the verify-signup screen in that case.
  signUp: (email: string, password: string, captchaToken?: string) => Promise<{ needsConfirmation: boolean }>
  // Resolves true once signed out. Under basic auth that needs the server to
  // end the session; when it cannot, the user stays signed in, signOutError
  // says so, and the sign-out stays pending (retried on reconnect and at the
  // next app start, before any session is adopted).
  signOut: () => Promise<boolean>
  signOutError: string | null
  sendPasswordReset: (email: string, captchaToken?: string) => Promise<void>
  updatePassword: (newPassword: string) => Promise<void>
  // Verify the 6-digit recovery code from the reset email, then set a new
  // password in one shot. Use this on corporate inboxes (Microsoft ATP,
  // Google Safe Browsing) where link-scanning burns single-use tokens
  // before the user can click.
  verifyRecoveryCode: (email: string, code: string, newPassword: string, captchaToken?: string) => Promise<boolean>
  // Same Safe-Links-survives motivation, signup path: the confirm-email
  // template carries {{ .Token }} and the user types it in. On success
  // Supabase establishes the session — no password reset needed since
  // the password was set at signUp time.
  verifySignupCode: (email: string, code: string, captchaToken?: string) => Promise<boolean>
  // Invite flow: admin sends an invite, the email carries {{ .Token }}.
  // The user types the code + sets a password in one shot.
  verifyInviteCode: (email: string, code: string, newPassword: string, captchaToken?: string) => Promise<boolean>
  error: string | null
  info: string | null
}

const AuthCtx = createContext<AuthContextValue>({
  user: null,
  loading: true,
  provider: 'none',
  publicDeployment: false,
  passwordRecovery: false,
  signIn: async () => {},
  signUp: async () => ({ needsConfirmation: false }),
  signOut: async () => true,
  signOutError: null,
  sendPasswordReset: async () => {},
  updatePassword: async () => {},
  verifyRecoveryCode: async () => false,
  verifySignupCode: async () => false,
  verifyInviteCode: async () => false,
  error: null,
  info: null,
})

// Standard Context provider + consumer-hook pairing (AuthProvider/useAuth);
// splitting the hook into its own file would only serve Fast Refresh
// granularity, at the cost of the usual
// "import { AuthProvider, useAuth } from './AuthContext'" call sites
// everywhere auth is used. Same pattern as arePostsEqual's disable in
// PostCard.tsx.
// eslint-disable-next-line react-refresh/only-export-components
export function useAuth() {
  return useContext(AuthCtx)
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _supabaseClient: any = null

interface ProviderInfo {
  provider: 'none' | 'basic' | 'supabase'
  public_deployment?: boolean
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null)
  const [loading, setLoading] = useState(true)
  const [provider, setProvider] = useState<'none' | 'basic' | 'supabase'>('none')
  const [publicDeployment, setPublicDeployment] = useState(false)
  const [passwordRecovery, setPasswordRecovery] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [info, setInfo] = useState<string | null>(null)
  const [signOutError, setSignOutError] = useState<string | null>(null)
  // In-memory twin of the stored pending marker, for when localStorage is blocked.
  const [signOutPending, setSignOutPending] = useState(false)
  const signOutRunning = useRef(false)

  // Every user adoption goes through here: the offline data is wiped first
  // when it belonged to a different user, before any data hook can render it.
  const adoptUser = useCallback(async (u: AuthUser) => {
    await claimOfflineData(u.id)
    setUser(u)
  }, [])

  // Fetches /auth/me and adopts the session user when one exists. A 401/403
  // ApiError just means "not logged in" — not an error state, so it's
  // swallowed here (matches the pre-request() behavior of checking `meRes.ok`
  // and doing nothing on failure), after wiping the offline data: the session
  // ended, possibly by expiry rather than an explicit sign-out. Any other
  // ApiError (5xx) leaves the data alone. Anything else (a network-level
  // failure, thrown by fetch() itself before a response exists) propagates
  // to the caller: at init() time that's the outer catch below; when called
  // right after signIn/signUp it surfaces to LoginPage's handleSubmit catch
  // (FE-19) as a "Network error" rather than silently leaving the user
  // stuck on a spinner.
  const loadMe = useCallback(async () => {
    try {
      const me = await request<AuthUser>('/auth/me')
      await adoptUser(me)
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 401 || err.status === 403) await releaseOfflineData()
        return
      }
      throw err
    }
  }, [adoptUser])

  // Discover provider and initialize auth state
  useEffect(() => {
    async function init() {
      try {
        // Discover provider + deployment mode
        const data = await request<ProviderInfo>('/auth/provider')
        const p = data.provider
        setProvider(p)
        setPublicDeployment(Boolean(data.public_deployment))

        if (p === 'none') {
          // No auth — stub user, always authenticated
          await adoptUser({ id: '00000000-0000-0000-0000-000000000000', email: 'stub@ficino.dev', display_name: 'You' })
          setLoading(false)
          return
        }

        if (p === 'basic') {
          // A sign-out the server never confirmed ends first: the session
          // cookie it left behind must not be adopted by whoever opens the app.
          if (pendingSignOut.isSet()) {
            if (await endServerSession()) {
              pendingSignOut.clear()
            } else {
              setError(SIGN_OUT_PENDING_AT_START)
              setLoading(false)
              return
            }
          }
          // Check if we have a valid session
          await loadMe()
          setLoading(false)
          return
        }

        if (p === 'supabase') {
          // Initialize Supabase client
          const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
          const supabaseKey = import.meta.env.VITE_SUPABASE_ANON_KEY
          if (!supabaseUrl || !supabaseKey) {
            setError('Supabase config missing (VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY)')
            setLoading(false)
            return
          }
          const { createClient } = await import('@supabase/supabase-js')
          const supabase = createClient(supabaseUrl, supabaseKey)
          ;_supabaseClient = supabase

          // Register the sync token getter before anything makes an API call.
          // api.ts reads _currentAccessToken on every request and attaches
          // "Authorization: Bearer <token>" when present.
          setAuthTokenGetter(() => _currentAccessToken)

          const { data: { session } } = await supabase.auth.getSession()
          if (session) {
            _currentAccessToken = session.access_token ?? null
            await adoptUser({ id: session.user.id, email: session.user.email || '', display_name: null })
          }

          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          supabase.auth.onAuthStateChange((event: string, session: any) => {
            _currentAccessToken = session?.access_token ?? null
            if (session) {
              void adoptUser({ id: session.user.id, email: session.user.email || '', display_name: null })
            } else {
              setUser(null)
              void releaseOfflineData()
            }
            // PASSWORD_RECOVERY is fired when the user lands from a
            // "Reset your password" email. Supabase has already exchanged
            // the recovery token for a short-lived session — the only
            // valid action on it is updateUser({password}), after which
            // Supabase upgrades it to a normal session. We flip the flag
            // so the login surface renders a new-password form instead
            // of dropping the user straight into the app.
            if (event === 'PASSWORD_RECOVERY') {
              setPasswordRecovery(true)
            }
          })

          setLoading(false)
          return
        }
      } catch (err) {
        // Self-host default: if /auth/provider is unreachable AND the frontend
        // wasn't built against an explicit API origin, assume a single-user
        // local dev install and drop in as the stub user. On hosted deploys
        // VITE_API_BASE is always set — a failed fetch there is a real outage
        // and silently granting stub access would be an auth bypass.
        // The stub is set without claiming the offline data: this path also
        // runs when the app is opened offline or the API is restarting, which
        // is neither a sign-in nor a session end, and the offline data (and
        // its stored owner) is exactly what an offline open needs.
        if (!import.meta.env.VITE_API_BASE) {
          setProvider('none')
          setUser({ id: '00000000-0000-0000-0000-000000000000', email: 'stub@ficino.dev', display_name: 'You' })
        } else {
          setError('Cannot reach API — please try again in a moment.')
        }
        console.error('auth/provider discovery failed:', err)
      }
      setLoading(false)
    }
    init()
  }, [loadMe, adoptUser])

  const signIn = useCallback(async (email: string, password: string, captchaToken?: string) => {
    setError(null)
    if (provider === 'basic') {
      try {
        await request('/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password }),
        })
        // The new session cookie replaced any one a failed sign-out left.
        pendingSignOut.clear()
        await loadMe()
      } catch (err) {
        if (err instanceof ApiError) {
          setError(getApiErrorDetail(err, 'Login failed'))
          return
        }
        throw err // network-level failure — surfaces to LoginPage's catch (FE-19)
      }
    } else if (provider === 'supabase') {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const supabase = _supabaseClient as any
      const { error: err } = await supabase.auth.signInWithPassword({
        email, password,
        options: captchaToken ? { captchaToken } : undefined,
      })
      if (err) setError(err.message)
    }
  }, [provider, loadMe])

  const signUp = useCallback(async (email: string, password: string, captchaToken?: string): Promise<{ needsConfirmation: boolean }> => {
    setError(null)
    setInfo(null)
    if (provider === 'basic') {
      try {
        await request('/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password }),
        })
        pendingSignOut.clear()
        await loadMe()
        return { needsConfirmation: false }
      } catch (err) {
        if (err instanceof ApiError) {
          setError(getApiErrorDetail(err, 'Registration failed'))
          return { needsConfirmation: false }
        }
        throw err // network-level failure — surfaces to LoginPage's catch (FE-19)
      }
    } else if (provider === 'supabase') {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const supabase = _supabaseClient as any
      const { data, error: err } = await supabase.auth.signUp({
        email, password,
        options: captchaToken ? { captchaToken } : undefined,
      })
      if (err) {
        setError(err.message)
        return { needsConfirmation: false }
      }
      // When "Confirm email" is ON in Supabase Auth settings, signUp
      // returns a user but no session — the confirmation email has been
      // sent. The caller advances to verify-signup so the user can enter
      // the OTP code from the email. When confirmation is OFF, a session
      // is returned directly and onAuthStateChange logs the user in.
      const needsConfirmation = !data?.session
      if (needsConfirmation) {
        setInfo('Check your email for a confirmation code.')
      }
      return { needsConfirmation }
    }
    return { needsConfirmation: false }
  }, [provider, loadMe])

  const sendPasswordReset = useCallback(async (email: string, captchaToken?: string) => {
    setError(null)
    setInfo(null)
    if (provider === 'supabase') {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const supabase = _supabaseClient as any
      const redirectTo = typeof window !== 'undefined'
        ? `${window.location.origin}/auth/reset`
        : undefined
      const { error: err } = await supabase.auth.resetPasswordForEmail(email, {
        redirectTo,
        captchaToken,
      })
      if (err) {
        setError(err.message)
        return
      }
      setInfo('Check your email for a reset code.')
    } else {
      setError('Password reset is only available with Supabase auth.')
    }
  }, [provider])

  const verifyRecoveryCode = useCallback(async (email: string, code: string, newPassword: string, captchaToken?: string): Promise<boolean> => {
    setError(null)
    setInfo(null)
    if (provider !== 'supabase') {
      setError('Recovery code is only available with Supabase auth.')
      return false
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const supabase = _supabaseClient as any
    const cleanCode = code.trim()
    const { data, error: vErr } = await supabase.auth.verifyOtp({
      email,
      token: cleanCode,
      type: 'recovery',
      options: captchaToken ? { captchaToken } : undefined,
    })
    if (vErr || !data?.session) {
      setError(vErr?.message || 'Invalid or expired code.')
      return false
    }
    // verifyOtp established the session; updateUser now sets the password.
    const { error: uErr } = await supabase.auth.updateUser({ password: newPassword })
    if (uErr) {
      setError(uErr.message)
      return false
    }
    setPasswordRecovery(false)
    setInfo('Password updated — you are signed in.')
    return true
  }, [provider])

  const verifySignupCode = useCallback(async (email: string, code: string, captchaToken?: string): Promise<boolean> => {
    setError(null)
    setInfo(null)
    if (provider !== 'supabase') {
      setError('Signup confirmation is only available with Supabase auth.')
      return false
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const supabase = _supabaseClient as any
    const { data, error: vErr } = await supabase.auth.verifyOtp({
      email,
      token: code.trim(),
      type: 'signup',
      options: captchaToken ? { captchaToken } : undefined,
    })
    if (vErr || !data?.session) {
      setError(vErr?.message || 'Invalid or expired code.')
      return false
    }
    setInfo('Email confirmed — you are signed in.')
    return true
  }, [provider])

  const verifyInviteCode = useCallback(async (email: string, code: string, newPassword: string, captchaToken?: string): Promise<boolean> => {
    setError(null)
    setInfo(null)
    if (provider !== 'supabase') {
      setError('Invite confirmation is only available with Supabase auth.')
      return false
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const supabase = _supabaseClient as any
    const { data, error: vErr } = await supabase.auth.verifyOtp({
      email,
      token: code.trim(),
      type: 'invite',
      options: captchaToken ? { captchaToken } : undefined,
    })
    if (vErr || !data?.session) {
      setError(vErr?.message || 'Invalid or expired code.')
      return false
    }
    // verifyOtp established the session; the invite flow also requires
    // the user to set a password before they can sign in next time.
    const { error: uErr } = await supabase.auth.updateUser({ password: newPassword })
    if (uErr) {
      setError(uErr.message)
      return false
    }
    setInfo('Invite accepted — you are signed in.')
    return true
  }, [provider])

  const updatePassword = useCallback(async (newPassword: string) => {
    setError(null)
    setInfo(null)
    if (provider === 'supabase') {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const supabase = _supabaseClient as any
      const { error: err } = await supabase.auth.updateUser({ password: newPassword })
      if (err) {
        setError(err.message)
        return
      }
      setPasswordRecovery(false)
      setInfo('Password updated — you are signed in.')
    } else {
      setError('Password update is only available with Supabase auth.')
    }
  }, [provider])

  // The server confirmed the session is over: now the app may show it.
  const finishSignOut = useCallback(() => {
    pendingSignOut.clear()
    setSignOutPending(false)
    setSignOutError(null)
    setUser(null)
  }, [])

  // One logout run at a time (a click and a reconnect can overlap).
  const tryEndSession = useCallback(async (): Promise<boolean> => {
    if (signOutRunning.current) return false
    signOutRunning.current = true
    try {
      const ended = await endServerSession()
      if (ended) finishSignOut()
      else setSignOutError(SIGN_OUT_FAILED)
      return ended
    } finally {
      signOutRunning.current = false
    }
  }, [finishSignOut])

  const signOut = useCallback(async (): Promise<boolean> => {
    // Wipe per-user IndexedDB and the figure cache first, whatever the
    // server answers: the user asked to leave this device, and none of the
    // offline stores carry a userId key, so leaving them would show the next
    // user the prior user's bookmarks / annotations / etc. Errors are
    // swallowed — some stale data may linger.
    await releaseOfflineData()
    if (provider === 'basic') {
      // The session cookie is HttpOnly: only the server can end the session.
      // The signed-out state is shown only once it has (see tryEndSession);
      // until then the sign-out is pending, also across a reload.
      setSignOutError(null)
      pendingSignOut.mark()
      setSignOutPending(true)
      return tryEndSession()
    } else if (provider === 'supabase') {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const supabase = _supabaseClient as any
      await supabase.auth.signOut()
      setUser(null)
    }
    return true
  }, [provider, tryEndSession])

  // A pending sign-out finishes on its own when the connection returns.
  useEffect(() => {
    if (provider !== 'basic' || !signOutPending) return
    const onOnline = () => { void tryEndSession() }
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [provider, signOutPending, tryEndSession])

  return (
    <AuthCtx.Provider value={{
      user, loading, provider, publicDeployment, passwordRecovery,
      signIn, signUp, signOut, signOutError, sendPasswordReset, updatePassword,
      verifyRecoveryCode, verifySignupCode, verifyInviteCode,
      error, info,
    }}>
      {children}
    </AuthCtx.Provider>
  )
}
