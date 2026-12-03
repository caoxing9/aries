// Compact layered provider mark(s) for a conversation row or summary card:
// - Single model: crisp Mark with a Tooltip naming the active provider & model.
// - In-place handoff chain: tightly overlapped circular badges (50% overlap,
//   capped at 3 visible badges / max 34px width) with a structured Tooltip
//   displaying the full chronological handoff history.

import { ArrowRight } from 'lucide-react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { t } from '@/i18n'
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
    return entry.model ? `${p} · ${entry.model}` : p
  }

  if (trail.length === 1) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            className={cn('inline-flex shrink-0 items-center justify-center', className)}
            data-testid="provider-stack"
            data-count={1}
          >
            <Mark provider={trail[0].provider} size={size} />
          </span>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={6} className="text-[11.5px]">
          {labelOf(trail[0])}
        </TooltipContent>
      </Tooltip>
    )
  }

  const shown = trail.slice(-MAX_STACK)
  const overflow = trail.length > MAX_STACK
  const badgeBox = size + 2
  const glyphSize = Math.max(10, size - 3)
  const overlapPx = Math.round(badgeBox * 0.44)
  const maxWidth = badgeBox + (MAX_STACK - 1) * (badgeBox - overlapPx)

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className={cn('isolate inline-flex shrink-0 items-center', className)}
          style={{ maxWidth }}
          data-testid="provider-stack"
          data-count={trail.length}
        >
          {shown.map((entry, idx) => {
            const isCurrent = idx === shown.length - 1
            return (
              <span
                key={`${entry.provider}:${idx}`}
                className={cn(
                  'inline-flex shrink-0 items-center justify-center rounded-full bg-card ring-1 transition-opacity',
                  ringClass,
                  !isCurrent && 'opacity-80',
                  overflow && idx === 0 && 'shadow-[-2px_0_0_0_var(--border)]',
                )}
                style={{
                  width: badgeBox,
                  height: badgeBox,
                  marginLeft: idx > 0 ? -overlapPx : 0,
                  zIndex: idx + 1,
                }}
              >
                <Mark provider={entry.provider} size={glyphSize} />
              </span>
            )
          })}
        </span>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={6} className="max-w-[300px] p-2">
        <div className="flex flex-col gap-1">
          <span className="text-[10.5px] font-medium opacity-75">{t('Handoff history')}</span>
          <div className="flex flex-wrap items-center gap-1 text-[11.5px]">
            {trail.map((entry, idx) => (
              <span key={`${entry.provider}:${idx}`} className="inline-flex items-center gap-1">
                {idx > 0 && <ArrowRight className="size-3 opacity-60" />}
                <Mark provider={entry.provider} size={12} />
                <span className={cn(idx === trail.length - 1 ? 'font-medium' : 'opacity-80')}>{labelOf(entry)}</span>
              </span>
            ))}
          </div>
        </div>
      </TooltipContent>
    </Tooltip>
  )
}
