// The Session section's sign-out button: a sign-out the server could not
// confirm must say so (the user is still signed in), and the button must not
// be pressed twice while one is running.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'

const auth = {
  user: { id: 'user-a', email: 'a@example.test', display_name: null },
  provider: 'basic' as 'none' | 'basic' | 'supabase',
  signOut: vi.fn(async () => true),
  signOutError: null as string | null,
}
vi.mock('../../auth/AuthContext', () => ({ useAuth: () => auth }))
vi.mock('../../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
  return { ...actual, getMe: vi.fn(async () => ({ display_name: null })), listAuditLog: vi.fn(async () => []) }
})

import { AccountTab } from './AccountTab'

const settings = { theme: 'dark', font_size: 'normal', post_spacing: 'comfortable' }

describe('AccountTab sign-out', () => {
  beforeEach(() => {
    auth.provider = 'basic'
    auth.signOutError = null
    auth.signOut = vi.fn(async () => true)
  })
  afterEach(() => cleanup())

  it('shows the still-signed-in message as an alert and offers a retry', async () => {
    auth.signOutError = 'Sign-out did not finish. You are still signed in on this browser.'
    render(<AccountTab settings={settings} onUpdate={async () => true} />)
    const alert = await screen.findByText(/still signed in on this browser/)
    expect(alert.closest('[role="alert"]')).toBeTruthy()
    expect(screen.getByRole('button', { name: /try sign-out again/i })).toBeTruthy()
  })

  it('disables the button while a sign-out is running', async () => {
    let release: (v: boolean) => void = () => {}
    auth.signOut = vi.fn(() => new Promise<boolean>((r) => { release = r }))
    render(<AccountTab settings={settings} onUpdate={async () => true} />)
    const button = screen.getByRole('button', { name: /^sign out$/i }) as HTMLButtonElement
    fireEvent.click(button)
    await waitFor(() => expect((screen.getByRole('button', { name: /signing out/i }) as HTMLButtonElement).disabled).toBe(true))
    fireEvent.click(screen.getByRole('button', { name: /signing out/i }))
    expect(auth.signOut).toHaveBeenCalledTimes(1)
    release(false)
    await waitFor(() => expect((screen.getByRole('button', { name: /sign out/i }) as HTMLButtonElement).disabled).toBe(false))
  })

  it('has no sign-out surface under AUTH_PROVIDER=none', async () => {
    auth.provider = 'none'
    render(<AccountTab settings={settings} onUpdate={async () => true} />)
    await waitFor(() => expect(screen.queryByText(/Recent Account Activity/)).toBeTruthy())
    expect(screen.queryByRole('button', { name: /sign out/i })).toBeNull()
  })
})
