import { Hand } from 'lucide-react'
import { useEffect, useState } from 'react'
import { t } from '@/i18n'
import { type RowStatus, STATUS_LABEL } from '@aries/core/sidebar'
import { cn } from '@/lib/utils'

const DOT: Record<RowStatus, string> = {
  idle: 'bg-[var(--dot-idle)]',
  running: 'bg-[var(--dot-running)]',
  'needs-you': 'bg-[var(--dot-warning)]',
  done: 'bg-[var(--dot-success)]',
  failed: 'bg-[var(--dot-danger)]',
}

/** A 7 pt status dot. */
export function Dot({ status, className }: { status: RowStatus; className?: string }) {
  return <span className={cn('inline-block size-[7px] shrink-0 rounded-full', DOT[status], className)} />
}

/** Claude Code's working mark: six glyphs, each in its turn, out and back. */
const MARKS = ['·', '✢', '✳\u{fe0e}', '✶', '✻', '✽']
const TURNS = [0, 1, 2, 3, 4, 5, 4, 3, 2, 1]

// Single shared 120ms ticker across all mounted Spark instances so multiple
// concurrent running workers animate in lockstep on one timer instead of N.
let sparkStep = 0
let sparkTimer: ReturnType<typeof setInterval> | null = null
const sparkListeners = new Set<() => void>()

function isMotionReduced(): boolean {
  if (typeof window === 'undefined') return true
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return true
  return document.documentElement.dataset.motion === 'reduced'
}

function subscribeSpark(cb: () => void): () => void {
  sparkListeners.add(cb)
  if (!sparkTimer) {
    sparkTimer = setInterval(() => {
      if (isMotionReduced()) return
      sparkStep = (sparkStep + 1) % TURNS.length
      for (const fn of sparkListeners) fn()
    }, 120)
  }
  return () => {
    sparkListeners.delete(cb)
    if (sparkListeners.size === 0 && sparkTimer) {
      clearInterval(sparkTimer)
      sparkTimer = null
    }
  }
}

export function Spark({ size = 13, className }: { size?: number; className?: string }) {
  const [, bump] = useState(0)
  useEffect(() => {
    if (isMotionReduced()) return
    return subscribeSpark(() => bump((n) => n + 1))
  }, [])
  const glyph = isMotionReduced() ? MARKS[2] : MARKS[TURNS[sparkStep]]
  return (
    <span
      aria-hidden
      className={cn('inline-flex shrink-0 items-center justify-center font-mono text-primary', className)}
      style={{ width: size, height: size, fontSize: size, lineHeight: `${size}px`, fontFamily: 'Menlo, monospace' }}
    >
      {glyph}
    </span>
  )
}

/**
 * A sidebar row's mark: nothing at rest, a hand
 * raised when it waits for you, the working mark while it runs, else a dot.
 */
export function StatusMark({ status, className }: { status: RowStatus; className?: string }) {
  const label = t(STATUS_LABEL[status])
  return (
    <span
      className={cn('inline-flex size-[15px] shrink-0 items-center justify-center', className)}
      role={status === 'idle' ? undefined : 'img'}
      aria-label={status === 'idle' ? undefined : label}
      title={status === 'idle' ? undefined : label}
      data-status={status}
    >
      {status === 'needs-you' ? (
        <Hand className="hand-wave size-[13px] text-[var(--dot-warning)]" />
      ) : status === 'running' ? (
        <Spark />
      ) : status !== 'idle' ? (
        <Dot status={status} />
      ) : null}
    </span>
  )
}
