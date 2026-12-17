import { cn } from '@/lib/utils'

/**
 * A workspace's or agent's state at a glance: working (pulsing clay),
 * waiting on you (amber), failed (red), finished and unread (green),
 * waiting for the usage limit to lift (a grey ring: it goes on by itself).
 */
export function StatusDot({ status, className }: { status: string; className?: string }) {
  if (status === 'waiting') {
    return (
      <span
        data-status="waiting"
        className={cn('size-2 shrink-0 rounded-full border-[1.5px] border-muted-foreground', className)}
      />
    )
  }
  const tone =
    status === 'running' || status === 'initializing'
      ? 'bg-primary pulse-dot'
      : status === 'needs_input' || status === 'needs-you' || status === 'attention' || status === 'permission'
        ? 'bg-warning'
        : status === 'failed' || status === 'error'
          ? 'bg-destructive'
          : status === 'done' || status === 'finished'
            ? 'bg-success'
            : null
  if (!tone) return <span className={cn('size-2 shrink-0', className)} />
  return <span className={cn('size-2 shrink-0 rounded-full', tone, className)} />
}
