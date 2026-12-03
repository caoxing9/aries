// Layered provider mark(s) for a conversation row or header:
// - Single model: crisp single Mark aligned with the title.
// - In-place handoff chain: overlapping circular badges showing historical
//   providers stacked beneath the active provider (latest on top), up to 3 deep.

import { type Agent, providerTrailOf } from '@aries/core/model'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { Mark } from '../composer/marks'

const MAX_STACK = 3

export function ProviderStack({
  agent,
  size = 14,
  ringClass = 'ring-sidebar',
  className,
}: {
  agent: Agent
  size?: number
  /** Ring color matching the surface underneath so stacked badges cut out cleanly. */
  ringClass?: string
  className?: string
}) {
  const providers = useApp((s) => s.providers)
  const trail = providerTrailOf(agent)
  if (!trail.length) return null

  const labelOf = (entry: { provider: string; model?: string }) => {
    const p = providers.find((x) => x.id === entry.provider)?.label ?? entry.provider
    return entry.model ? `${p} (${entry.model})` : p
  }
  const title = trail.map(labelOf).join(' → ')

  if (trail.length === 1) {
    return (
      <span
        className={cn('inline-flex shrink-0 items-center justify-center', className)}
        title={title}
        data-testid="provider-stack"
        data-count={1}
      >
        <Mark provider={trail[0].provider} size={size} />
      </span>
    )
  }

  const hidden = Math.max(0, trail.length - MAX_STACK)
  const shown = trail.slice(-MAX_STACK)
  const badgeBox = size + 4

  return (
    <span
      className={cn('inline-flex shrink-0 items-center', className)}
      title={title}
      data-testid="provider-stack"
      data-count={trail.length}
    >
      {hidden > 0 && (
        <span
          className={cn(
            'inline-flex items-center justify-center rounded-full bg-muted text-[9px] font-semibold text-muted-foreground ring-[1.5px]',
            ringClass,
          )}
          style={{ width: badgeBox, height: badgeBox, zIndex: 0 }}
        >
          +{hidden}
        </span>
      )}
      {shown.map((entry, idx) => {
        const isCurrent = idx === shown.length - 1
        return (
          <span
            key={`${entry.provider}:${idx}`}
            className={cn(
              'inline-flex items-center justify-center rounded-full bg-card ring-[1.5px] transition-opacity',
              ringClass,
              (idx > 0 || hidden > 0) && '-ml-1.5',
              !isCurrent && 'opacity-75',
            )}
            style={{ width: badgeBox, height: badgeBox, zIndex: idx + 1 }}
          >
            <Mark provider={entry.provider} size={Math.max(11, size - 2)} />
          </span>
        )
      })}
    </span>
  )
}
