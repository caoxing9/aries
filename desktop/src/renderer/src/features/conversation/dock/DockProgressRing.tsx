import { childOutcome, type UnifiedChild } from '@aries/core/subagents'
import { cn } from '@/lib/utils'

export type CalmTone = 'active' | 'warn' | 'done' | 'stopped'

export function childCalmTone(child: UnifiedChild): CalmTone {
  const out = childOutcome(child)
  if (out === 'waiting' || out === 'interrupted' || out === 'failed') return 'warn'
  if (out === 'running') return 'active'
  if (out === 'canceled') return 'stopped'
  return 'done'
}

export function CalmDot({ tone, className }: { tone: CalmTone; className?: string }) {
  return (
    <span
      className={cn(
        'inline-block size-[6.5px] shrink-0 rounded-full',
        tone === 'active' && 'bg-primary',
        tone === 'warn' && 'bg-(--dot-warn)',
        tone === 'done' && 'bg-(--dot-ok)/80',
        tone === 'stopped' && 'bg-(--fg-faint)',
        className,
      )}
    />
  )
}

export function DockProgressRing({ done, total }: { done: number; total: number }) {
  const r = 6
  const c = 2 * Math.PI * r
  const ratio = total > 0 ? Math.max(0.14, done / total) : 0
  const offset = c * (1 - ratio)
  return (
    <span className="inline-flex size-4 shrink-0 items-center justify-center">
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r={r} fill="none" stroke="var(--border-strong)" strokeWidth="1.8" />
        <circle
          cx="8"
          cy="8"
          r={r}
          fill="none"
          stroke="var(--primary)"
          strokeWidth="1.8"
          strokeDasharray={c.toFixed(1)}
          strokeDashoffset={offset.toFixed(1)}
          strokeLinecap="round"
          transform="rotate(-90 8 8)"
        />
      </svg>
    </span>
  )
}
