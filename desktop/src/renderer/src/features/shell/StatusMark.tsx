import { Clock, Hand } from 'lucide-react'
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

export function Dot({ status, className }: { status: RowStatus; className?: string }) {
  return <span className={cn('inline-block size-[7px] shrink-0 rounded-full', DOT[status], className)} />
}

const SPARK_GLYPH = '✳\u{fe0e}'

export function Spark({ size = 13, className }: { size?: number; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn('spark-glyph inline-flex shrink-0 items-center justify-center font-mono text-primary', className)}
      style={{ width: size, height: size, fontSize: size, lineHeight: `${size}px`, fontFamily: 'Menlo, monospace' }}
    >
      {SPARK_GLYPH}
    </span>
  )
}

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
