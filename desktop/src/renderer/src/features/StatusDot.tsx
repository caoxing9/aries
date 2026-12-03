import { cn } from '@/lib/utils'

/**
 * A workspace's or agent's state at a glance: working (pulsing clay),
 * waiting on you (amber), failed (red), finished and unread (green).
 */
export function StatusDot({ status, className }: { status: string; className?: string }) {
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

export function statusLabel(status: string): string {
  switch (status) {
    case 'running':
    case 'initializing':
      return 'Working'
    case 'needs_input':
    case 'needs-you':
    case 'attention':
      return 'Needs you'
    case 'failed':
    case 'error':
      return 'Failed'
    case 'done':
      return 'Finished'
    default:
      return ''
  }
}
