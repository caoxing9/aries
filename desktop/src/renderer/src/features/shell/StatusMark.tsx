import { Hand } from 'lucide-react'
import { useEffect, useState } from 'react'
import { t } from '@/i18n'
import { type RowStatus, STATUS_LABEL } from '@sophon/core/sidebar'
import { cn } from '@/lib/utils'

const DOT: Record<RowStatus, string> = {
  idle: 'bg-[var(--dot-idle)]',
  running: 'bg-[var(--dot-running)]',
  'needs-you': 'bg-[var(--dot-warning)]',
  done: 'bg-[var(--dot-success)]',
  failed: 'bg-[var(--dot-danger)]',
}

/** A 7 pt status dot (`kit::status_dot`). */
export function Dot({ status, className }: { status: RowStatus; className?: string }) {
  return <span className={cn('inline-block size-[7px] shrink-0 rounded-full', DOT[status], className)} />
}

/** Claude Code's working mark: six glyphs, each in its turn, out and back (`kit::spark`). */
const MARKS = ['·', '✢', '✳\u{fe0e}', '✶', '✻', '✽']
const TURNS = [0, 1, 2, 3, 4, 5, 4, 3, 2, 1]

export function Spark({ size = 13, className }: { size?: number; className?: string }) {
  const [step, setStep] = useState(0)
  useEffect(() => {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
    const timer = setInterval(() => setStep((s) => (s + 1) % TURNS.length), 120)
    return () => clearInterval(timer)
  }, [])
  return (
    <span
      aria-hidden
      className={cn('inline-flex shrink-0 items-center justify-center font-mono text-primary', className)}
      style={{ width: size, height: size, fontSize: size, lineHeight: `${size}px`, fontFamily: 'Menlo, monospace' }}
    >
      {MARKS[TURNS[step]]}
    </span>
  )
}

/**
 * A sidebar row's mark (`projects::row_status`): nothing at rest, a hand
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
