// The note editor: bounded to the server's annotation limit, and a failed save keeps the editor (and the text) open
// with the server's reason instead of closing as if it had been saved.
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react'
import { PostCard, type PostCardProps } from './PostCard'
import { PersonasProvider, type PersonaMap } from '../../hooks/usePersonas'
import type { FeedPost } from '../../types'
import { ApiError } from '../../lib/api'
import { ANNOTATION_MAX_CHARS } from '../../lib/inputLimits'

vi.mock('../../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api')>()),
  sendReply: vi.fn(),
  sendZap: vi.fn(),
  getPostReplies: vi.fn(),
  getCitation: vi.fn(),
  regeneratePost: vi.fn(),
  deletePost: vi.fn(),
  updateSettings: vi.fn(),
  deleteReplyMessage: vi.fn(),
}))
vi.mock('../../lib/offline-cache', () => ({ cachePersonas: vi.fn(), getCachedPersonas: vi.fn() }))

afterEach(cleanup)

const PERSONAS: PersonaMap = {
  skeptic: { key: 'skeptic', handle: '@skeptic', name: 'The Skeptic', initials: 'SK', color: '#ff0000' },
}
const POST: FeedPost = {
  id: 1, persona: 'skeptic', post_type: 'post', content: 'x', paper_ref: null, time: '2024-01-01T00:00:00Z',
  likes: 0, retweets: 0, replies: 0, bookmarks: 0,
}

function openEditor(props: Partial<PostCardProps>) {
  render(
    <PersonasProvider value={PERSONAS}>
      <PostCard post={POST} feedId="feed-1" postIndex={0} annotation="old note" {...props} />
    </PersonasProvider>,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Edit note' }))
  return screen.getByPlaceholderText('Add a personal note...') as HTMLTextAreaElement
}

describe('PostCard note editor', () => {
  it('limits the note to the server cap', () => {
    const box = openEditor({ onAnnotationSave: vi.fn() })
    expect(box.maxLength).toBe(ANNOTATION_MAX_CHARS)
  })

  it('a refused save keeps the editor open and shows the server reason', async () => {
    const save = vi.fn().mockRejectedValue(
      new ApiError(422, 'API error 422', { detail: 'Annotation is too long (at most 10000 characters)' }),
    )
    const box = openEditor({ onAnnotationSave: save })
    fireEvent.change(box, { target: { value: 'new text' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
    expect(save).toHaveBeenCalledWith('feed-1', 0, 'new text')
    expect(screen.getByRole('alert').textContent).toBe('Annotation is too long (at most 10000 characters)')
    expect((screen.getByPlaceholderText('Add a personal note...') as HTMLTextAreaElement).value).toBe('new text')
  })

  it('a failed save without a server reason says so generically', async () => {
    const box = openEditor({ onAnnotationSave: vi.fn().mockRejectedValue(new Error('offline')) })
    fireEvent.change(box, { target: { value: 'new text' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
    expect(screen.getByRole('alert').textContent).toBe('Could not save the note. Try again.')
  })

  it('a successful save closes the editor', async () => {
    const box = openEditor({ onAnnotationSave: vi.fn().mockResolvedValue(undefined) })
    fireEvent.change(box, { target: { value: 'new text' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
    expect(screen.queryByPlaceholderText('Add a personal note...')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
