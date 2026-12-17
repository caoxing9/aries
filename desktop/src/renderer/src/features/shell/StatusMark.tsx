import { Clock, Hand } from 'lucide-react'
import { useEffect, useState } from 'react'
import { t } from '@/i18n'
import { type RowStatus, STATUS_LABEL } from '@aries/core/sidebar'
import { cn } from '@/lib/utils'

const DOT: Record<RowStatus, string> = {
  idle: 'bg-[var(--dot-idle)]',
  running: 'bg-[var(--dot-running)]',
  'needs-you': 'bg-[var(--dot-warning)]',
  waiting: 'bg-[var(--dot-idle)]',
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
// Automatically pauses when the document is hidden or reduced motion is enabled.
let sparkStep = 0
let sparkTimer: ReturnType<typeof setInterval> | null = null
const sparkListeners = new Set<() => void>()

let prefersReducedQuery: MediaQueryList | null = null
let prefersReducedMatches = false
let envListenersAttached = false

function initReducedMotion(): void {
  if (prefersReducedQuery || typeof window === 'undefined' || !window.matchMedia) return
  prefersReducedQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
  prefersReducedMatches = prefersReducedQuery.matches
  prefersReducedQuery.addEventListener('change', (e) => {
    prefersReducedMatches = e.matches
    syncSparkTimer()
  })
}

function isMotionReduced(): boolean {
  if (typeof window === 'undefined') return true
  initReducedMotion()
  return prefersReducedMatches || document.documentElement.dataset.motion === 'reduced'
}

function stopSparkTimer(): void {
  if (sparkTimer) {
    clearInterval(sparkTimer)
    sparkTimer = null
  }
}

function syncSparkTimer(): void {
  const shouldRun = sparkListeners.size > 0 && typeof document !== 'undefined' && !document.hidden && !isMotionReduced()
  if (!shouldRun) {
    stopSparkTimer()
    return
  }
  if (!sparkTimer) {
    sparkTimer = setInterval(() => {
      if (document.hidden || isMotionReduced()) {
        stopSparkTimer()
        return
      }
      sparkStep = (sparkStep + 1) % TURNS.length
      for (const fn of sparkListeners) fn()
    }, 120)
  }
}

function onSparkVisibilityChange(): void {
  syncSparkTimer()
}

function subscribeSpark(cb: () => void): () => void {
  sparkListeners.add(cb)
  if (!envListenersAttached && typeof document !== 'undefined') {
    envListenersAttached = true
    document.addEventListener('visibilitychange', onSparkVisibilityChange)
  }
  syncSparkTimer()
  return () => {
    sparkListeners.delete(cb)
    if (sparkListeners.size === 0) {
      stopSparkTimer()
      if (envListenersAttached && typeof document !== 'undefined') {
        envListenersAttached = false
        document.removeEventListener('visibilitychange', onSparkVisibilityChange)
      }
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
 * A sidebar row's mark: nothing at rest, a hand raised when it waits for
 * you, a clock while it waits out the usage limit, the working mark while it
 * runs, else a dot. `title`: what it says held over, in place of its state's name.
 */
export function StatusMark({ status, title, className }: { status: RowStatus; title?: string; className?: string }) {
  const label = title ?? t(STATUS_LABEL[status])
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
      ) : status === 'waiting' ? (
        <Clock className="size-[13px] text-muted-foreground" />
      ) : status === 'running' ? (
        <Spark />
      ) : status !== 'idle' ? (
        <Dot status={status} />
      ) : null}
    </span>
  )
}
