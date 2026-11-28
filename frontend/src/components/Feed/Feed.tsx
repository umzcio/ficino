import { useState, useEffect, useCallback, forwardRef } from 'react'
import { FileText, Loader2, AlertCircle } from 'lucide-react'
import { Virtuoso } from 'react-virtuoso'
import type { FeedPost } from '../../types'
import { getRepliedPostIndices, deletePost } from '../../lib/api'
import { useLikes } from '../../hooks/useLikes'
import { PostCard } from './PostCard'
import { ErrorBoundary } from '../_shared/ErrorBoundary'

const FALLBACK_BUTTON =
  'bg-transparent border border-border rounded-[20px] px-3 py-1 cursor-pointer text-xs font-semibold hover:bg-gold/5 transition-colors disabled:opacity-40 disabled:cursor-not-allowed'

// Placeholder for a post card that threw while rendering. The card's own menu (delete, regenerate) went down with
// it, so the placeholder offers a retry and a delete of its own; the rest of the feed renders as usual.
function PostErrorFallback({ reset, feedId, postIndex, onDeleted }: {
  reset: () => void
  feedId: string | null
  postIndex: number
  onDeleted: (postIndex: number) => void
}) {
  const [confirming, setConfirming] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [failed, setFailed] = useState(false)
  const handleDelete = async () => {
    if (!feedId) return
    if (!confirming) {
      setConfirming(true)
      return
    }
    setDeleting(true)
    setFailed(false)
    try {
      await deletePost(feedId, postIndex)
      onDeleted(postIndex)
    } catch {
      setFailed(true)
      setConfirming(false)
    } finally {
      setDeleting(false)
    }
  }
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 px-4 py-3 border-b border-border text-text-muted">
      <AlertCircle size={18} className="shrink-0 text-persona-skeptic" aria-hidden="true" />
      <p className="text-sm flex-1 min-w-[160px]">
        This post couldn&rsquo;t be displayed.{failed && ' Deleting it failed.'}
      </p>
      <button type="button" onClick={reset} className={`${FALLBACK_BUTTON} text-gold`}>Try again</button>
      {feedId && (
        <button
          type="button"
          onClick={handleDelete}
          disabled={deleting}
          className={FALLBACK_BUTTON}
          style={{ color: 'var(--color-persona-skeptic)' }}
        >
          {deleting ? 'Deleting...' : confirming ? 'Click again to confirm' : 'Delete post'}
        </button>
      )}
    </div>
  )
}

// Preserve the role="feed" semantic by overriding Virtuoso's List element.
// Virtuoso types the List ref as HTMLDivElement; cast through to keep its
// measurement API happy while rendering an <ol> for a11y.
const FeedList = forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  function FeedList(props, ref) {
    return (
      <ol
        role="feed"
        className="list-none p-0 m-0"
        {...(props as unknown as React.HTMLAttributes<HTMLOListElement>)}
        ref={ref as unknown as React.Ref<HTMLOListElement>}
      />
    )
  },
)

interface FeedProps {
  posts: FeedPost[]
  feedId: string | null
  feedState: 'idle' | 'loading' | 'generating' | 'complete' | 'error'
  generatingMeta: { step?: string; postProgress?: string }
  error: string | null
  activeTab: number
  isBookmarked: (feedId: string, postIndex: number) => string | null
  onBookmarkToggle: (feedId: string, postIndex: number, post: FeedPost) => void
  getAnnotation?: (feedId: string, postIndex: number) => string | null
  onAnnotationSave?: (feedId: string, postIndex: number, body: string) => void | Promise<unknown>
  onAnnotationDelete?: (feedId: string, postIndex: number) => void
  onPostClick?: (postIndex: number) => void
  onPersonaClick?: (key: string) => void
  onGenerate?: () => void
  onReplyBookmark?: (feedId: string, postIndex: number, messageIndex: number, snapshot: Record<string, unknown>) => void
  isReplyBookmarked?: (postIndex: number, messageIndex: number) => boolean
}

const STEP_LABELS: Record<string, string> = {
  scoping: 'Finding papers...',
  retrieving: 'Retrieving relevant chunks...',
  classifying: 'Detecting contradictions...',
  generating: 'Generating persona posts...',
}

const TAB_NAMES = ['For You', 'Debates', 'Methods', 'Findings']

// Tab index → category filter
const TAB_CATEGORIES: Record<number, string | null> = {
  0: null,         // For You — show all
  1: 'debates',    // Debates — quotes + replies
  2: 'methods',    // Methods — skeptic + methodologist
  3: 'findings',   // Findings — hype + figure posts
}

export function FeedContent({ posts, feedId, feedState, generatingMeta, error, activeTab, isBookmarked, onBookmarkToggle, getAnnotation, onAnnotationSave, onAnnotationDelete, onPostClick, onPersonaClick, onGenerate, onReplyBookmark, isReplyBookmarked }: FeedProps) {
  const [repliedIndices, setRepliedIndices] = useState<Set<number>>(new Set())
  // Track locally-deleted post indices for optimistic UI (persists until next feed reload)
  const [deletedIndices, setDeletedIndices] = useState<Set<number>>(new Set())
  const { isLiked, isReplyLiked, toggle: toggleLike, toggleReply: toggleReplyLike } = useLikes(feedId)
  const panelProps = {
    role: 'tabpanel' as const,
    id: `feed-panel-${activeTab}`,
    'aria-labelledby': `feed-tab-${activeTab}`,
    tabIndex: 0,
  }

  // Stable handler identities so PostCard's React.memo comparator can
  // actually skip re-renders. Per-post closures (onClick, which captures
  // `originalIndex`) can't be hoisted without changing PostCard's prop
  // shape — those stay inline and rely on the memo's explicit prop check.
  const handleBookmarkToggle = useCallback(
    (p: FeedPost, idx: number) => {
      if (feedId) onBookmarkToggle(feedId, idx, p)
    },
    [feedId, onBookmarkToggle],
  )
  const handlePostDeleted = useCallback(
    (idx: number) => setDeletedIndices((prev) => new Set(prev).add(idx)),
    [],
  )

  // Render-time state sync (React's endorsed alternative to "setState
  // inside an effect" for adjusting state when a prop changes — see
  // react.dev "Adjusting some state when a prop changes", and
  // MessagesView's consumedPaperId for the same pattern in this codebase).
  // Resets repliedIndices synchronously the instant feedId/feedState stop
  // pointing at a completed feed's reply data, instead of doing it from
  // inside the effect body (which the set-state-in-effect lint rule flags).
  // The actual fetch — which can't run during render — stays in the effect
  // below and repopulates repliedIndices asynchronously via .then().
  const [repliedKey, setRepliedKey] = useState(`${feedId}:${feedState}`)
  const currentRepliedKey = `${feedId}:${feedState}`
  if (currentRepliedKey !== repliedKey) {
    setRepliedKey(currentRepliedKey)
    if (!(feedId && feedState === 'complete')) {
      setRepliedIndices(new Set())
    }
  }

  useEffect(() => {
    if (feedId && feedState === 'complete') {
      getRepliedPostIndices(feedId).then((indices) => setRepliedIndices(new Set(indices))).catch(() => {})
    }
  }, [feedId, feedState])

  // deletedIndices is keyed to post-indices in the CURRENT feed — switching
  // feeds must reset it, or a delete on feed A hides whatever post happens
  // to sit at the same index in feed B. Same render-time-sync pattern as
  // repliedKey above: a pure reset-on-prop-change belongs in render, not an
  // effect.
  const [deletedFeedId, setDeletedFeedId] = useState(feedId)
  if (feedId !== deletedFeedId) {
    setDeletedFeedId(feedId)
    setDeletedIndices(new Set())
  }
  // If generating with no existing posts, show full-screen spinner. The
  // whole block is a live region so SR users hear step changes — doubly
  // important under prefers-reduced-motion where `.animate-spin` is
  // disabled and the spinner becomes a static glyph with no motion cue.
  if (feedState === 'generating' && posts.length === 0) {
    const stepLabel = STEP_LABELS[generatingMeta.step || ''] || 'Starting...'
    return (
      <div
        {...panelProps}
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="flex flex-col items-center justify-center py-20"
      >
        <Loader2 size={32} className="text-gold animate-spin mb-4" aria-hidden="true" />
        <p className="text-sm font-medium text-text mb-1">{stepLabel}</p>
        {generatingMeta.postProgress && (
          <p className="text-xs text-text-muted">
            Post {generatingMeta.postProgress}
          </p>
        )}
      </div>
    )
  }

  if (feedState === 'error') {
    return (
      // role="alert" so SR users who heard "Generating…" above are told
      // when the attempt fails instead of being left in silence.
      <div
        {...panelProps}
        role="alert"
        aria-atomic="true"
        className="flex flex-col items-center justify-center py-20 text-persona-skeptic"
      >
        <AlertCircle size={32} className="mb-4" aria-hidden="true" />
        <p className="text-sm font-medium mb-1">Generation failed</p>
        <p className="text-xs text-text-muted max-w-[300px] text-center">{error}</p>
      </div>
    )
  }

  if (posts.length === 0) {
    return (
      <div {...panelProps} className="flex flex-col items-center justify-center py-20 text-text-muted">
        <FileText size={48} strokeWidth={1} className="mb-4 text-gold/30" />
        <p className="text-lg font-semibold text-text-mid mb-2">No posts yet</p>
        <p className="text-sm">Upload papers and click Generate to create your feed</p>
      </div>
    )
  }

  // Filter soft-deleted posts (server-side flag or optimistic local set) and apply tab filter.
  // Precompute originalIndex in a single pass so the render loop stays O(N)
  // instead of calling posts.indexOf(post) for every item (was O(N^2)).
  const categoryFilter = TAB_CATEGORIES[activeTab] ?? null
  const filtered = posts
    .map((post, originalIndex) => ({ post, originalIndex }))
    .filter(({ post, originalIndex }) => !post.deleted && !deletedIndices.has(originalIndex))
    .filter(({ post }) => !categoryFilter || post.category === categoryFilter)

  if (filtered.length === 0 && posts.length > 0) {
    const tabNames = TAB_NAMES
    return (
      <div {...panelProps} className="flex flex-col items-center justify-center py-20 text-text-muted">
        <p className="text-sm">No {tabNames[activeTab]?.toLowerCase()} posts in this feed.</p>
        <p className="text-xs mt-1 text-text-subtle">Try generating again for more variety.</p>
      </div>
    )
  }

  return (
    <div {...panelProps}>
        <Virtuoso
          data={filtered}
          useWindowScroll
          components={{ List: FeedList }}
          computeItemKey={(_, { post, originalIndex }) => post.id ?? `post-${originalIndex}`}
          itemContent={(_, { post, originalIndex }) => (
            <li className="list-none">
              {/* One post that throws while rendering shows a placeholder instead of unmounting the feed (and the
                  app). Keyed on the post object, so a reloaded or regenerated post gets a fresh try. */}
              <ErrorBoundary
                label="post"
                resetKey={post}
                fallback={({ reset }) => (
                  <PostErrorFallback reset={reset} feedId={feedId} postIndex={originalIndex} onDeleted={handlePostDeleted} />
                )}
              >
                <PostCard
                  post={post}
                  feedId={feedId}
                  postIndex={originalIndex}
                  bookmarkedId={feedId ? isBookmarked(feedId, originalIndex) : null}
                  onBookmarkToggle={handleBookmarkToggle}
                  onClick={() => onPostClick?.(originalIndex)}
                  hasUserReply={repliedIndices.has(originalIndex)}
                  annotation={feedId ? getAnnotation?.(feedId, originalIndex) ?? null : null}
                  onAnnotationSave={onAnnotationSave}
                  onAnnotationDelete={onAnnotationDelete}
                  onPersonaClick={onPersonaClick}
                  liked={isLiked(originalIndex)}
                  onLikeToggle={toggleLike}
                  isReplyLiked={isReplyLiked}
                  onReplyLikeToggle={toggleReplyLike}
                  onReplyBookmark={onReplyBookmark}
                  isReplyBookmarked={isReplyBookmarked}
                  onPostDeleted={handlePostDeleted}
                />
              </ErrorBoundary>
            </li>
          )}
        />
        <div className="py-5 text-center">
          {feedState === 'generating' ? (
            <div
              role="status"
              aria-live="polite"
              aria-atomic="true"
              className="flex flex-col items-center gap-2 py-4"
            >
              <Loader2 size={24} className="text-gold animate-spin" aria-hidden="true" />
              <p className="text-sm text-text-muted">
                {STEP_LABELS[generatingMeta.step || ''] || 'Generating more posts...'}
                {generatingMeta.postProgress && ` (${generatingMeta.postProgress})`}
              </p>
            </div>
          ) : (
            <button
              onClick={onGenerate}
              className="bg-transparent border border-border rounded-[20px] text-gold px-6 py-2.5 cursor-pointer text-[15px] font-semibold hover:bg-gold/5 transition-colors"
            >
              {activeTab === 0 ? 'Generate more posts' : `Generate more ${TAB_NAMES[activeTab]?.toLowerCase()} posts`}
            </button>
          )}
        </div>
      </div>
  )
}
