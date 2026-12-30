import { Clock, Hand } from 'lucide-react'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { t } from '@/i18n'
import { type RowStatus, STATUS_LABEL } from '@aries/core/sidebar'
import { cn } from '@/lib/utils'
import { useSettings } from '@/store/settings'

const DOT: Record<RowStatus, string> = {
  idle: 'bg-[var(--dot-idle)]',
  running: 'bg-[var(--dot-running)]',
  'needs-you': 'bg-[var(--dot-warning)]',
  waiting: 'bg-[var(--dot-idle)]',
  done: 'bg-[var(--dot-success)]',
  failed: 'bg-[var(--dot-danger)]',
}

export function Dot({ status, className }: { status: RowStatus; className?: string }) {
  return <span className={cn('inline-block size-[7px] shrink-0 rounded-full', DOT[status], className)} />
}

const MARKS = ['·', '✢', '✳\u{fe0e}', '✶', '✻', '✽']
const TURNS = [0, 1, 2, 3, 4, 5, 4, 3, 2, 1]

let sparkStep = 0
let sparkTimer: ReturnType<typeof setInterval> | null = null
const sparkListeners = new Set<() => void>()
let visibilityAttached = false

const prefersReducedListeners = new Set<() => void>()
let prefersReducedQuery: MediaQueryList | null = null
let prefersReducedMatches = false

function onPrefersReducedChange(e: MediaQueryListEvent): void {
  prefersReducedMatches = e.matches
  for (const fn of prefersReducedListeners) fn()
}

function subscribePrefersReduced(onChange: () => void): () => void {
  prefersReducedListeners.add(onChange)
  if (!prefersReducedQuery && typeof window !== 'undefined' && window.matchMedia) {
    prefersReducedQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
    prefersReducedMatches = prefersReducedQuery.matches
    prefersReducedQuery.addEventListener('change', onPrefersReducedChange)
  }
  return () => {
    prefersReducedListeners.delete(onChange)
    if (prefersReducedListeners.size === 0 && prefersReducedQuery) {
      prefersReducedQuery.removeEventListener('change', onPrefersReducedChange)
      prefersReducedQuery = null
    }
  }
}

function getPrefersReduced(): boolean {
  if (prefersReducedQuery) return prefersReducedMatches
  if (typeof window === 'undefined' || !window.matchMedia) return true
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function stopSparkTimer(): void {
  if (sparkTimer) {
    clearInterval(sparkTimer)
    sparkTimer = null
  }
}

function syncSparkTimer(): void {
  const shouldRun = sparkListeners.size > 0 && typeof document !== 'undefined' && !document.hidden
  if (!shouldRun) {
    stopSparkTimer()
    return
  }
  if (!sparkTimer) {
    sparkTimer = setInterval(() => {
      if (document.hidden) {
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
  if (!visibilityAttached && typeof document !== 'undefined') {
    visibilityAttached = true
    document.addEventListener('visibilitychange', onSparkVisibilityChange)
  }
  syncSparkTimer()
  return () => {
    sparkListeners.delete(cb)
    if (sparkListeners.size === 0) {
      stopSparkTimer()
      if (visibilityAttached && typeof document !== 'undefined') {
        visibilityAttached = false
        document.removeEventListener('visibilitychange', onSparkVisibilityChange)
      }
    }
  }
}

export function Spark({ size = 14, className }: { size?: number; className?: string }) {
  const [, bump] = useState(0)
  const settingReduced = useSettings((s) => s.motion === 'reduced')
  const mediaReduced = useSyncExternalStore(subscribePrefersReduced, getPrefersReduced, () => true)
  const reduced = settingReduced || mediaReduced
  useEffect(() => {
    if (reduced) return
    return subscribeSpark(() => bump((n) => n + 1))
  }, [reduced])
  const glyph = reduced ? MARKS[2] : MARKS[TURNS[sparkStep]]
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

export function StatusMark({ status, title, className }: { status: RowStatus; title?: string; className?: string }) {
  const label = title ?? t(STATUS_LABEL[status])
  return (
    <span
      className={cn('inline-flex size-(--icon-md) shrink-0 items-center justify-center', className)}
      role={status === 'idle' ? undefined : 'img'}
      aria-label={status === 'idle' ? undefined : label}
      title={status === 'idle' ? undefined : label}
      data-status={status}
    >
      {status === 'needs-you' ? (
        <Hand className="hand-wave size-(--icon-sm) text-[var(--dot-warning)]" />
      ) : status === 'waiting' ? (
        <Clock className="size-(--icon-sm) text-muted-foreground" />
      ) : status === 'running' ? (
        <Spark />
      ) : status !== 'idle' ? (
        <Dot status={status} />
      ) : null}
    </span>
  )
}
