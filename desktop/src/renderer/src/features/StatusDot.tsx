import { cn } from '@/lib/utils'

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
