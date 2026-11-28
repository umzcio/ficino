// Render tests for DangerButton's confirm flow, including the plan-024
// failure state. Distinct from primitives.test.ts, which covers the
// runDangerConfirm helper in the node environment.
import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { DangerButton, EditableField } from './primitives'
import { vi } from 'vitest'

afterEach(cleanup)

describe('DangerButton', () => {
  it('clicking the label reveals Confirm and Cancel', () => {
    render(<DangerButton label="Delete everything" onConfirm={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete everything' }))
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()
  })

  it('shows "Done" after a resolving confirm', async () => {
    render(<DangerButton label="Delete everything" onConfirm={() => Promise.resolve()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete everything' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(await screen.findByText('Done')).toBeTruthy()
    expect(screen.queryByText('Failed — try again')).toBeNull()
  })

  it('shows the failure state (not "Done") after a rejecting confirm', async () => {
    render(<DangerButton
      label="Delete everything"
      onConfirm={() => Promise.reject(new Error('boom'))}
    />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete everything' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(await screen.findByText('Failed — try again')).toBeTruthy()
    expect(screen.queryByText('Done')).toBeNull()
    // Confirm stays available so the user can retry.
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeTruthy()
  })
})

describe('EditableField maxLength (security review)', () => {
  function edit(props: { prefix?: string; value: string }) {
    const onSave = vi.fn()
    render(<EditableField label="Handle" maxLength={10} onSave={onSave} {...props} />)
    fireEvent.click(screen.getByRole('button'))
    const input = screen.getByRole('textbox') as HTMLInputElement
    return { input, onSave }
  }

  it('bounds the input and the saved value, prefix included', () => {
    const { input, onSave } = edit({ prefix: '@', value: '@you' })
    expect(input.maxLength).toBe(10)
    fireEvent.change(input, { target: { value: 'abcdefghijklmnop' } })
    fireEvent.blur(input)
    expect(onSave).toHaveBeenCalledWith('@abcdefghi')
  })

  it('cuts by code points without a prefix', () => {
    const { input, onSave } = edit({ value: 'You' })
    fireEvent.change(input, { target: { value: '😀'.repeat(12) } })
    fireEvent.blur(input)
    expect(onSave).toHaveBeenCalledWith('😀'.repeat(10))
  })
})
