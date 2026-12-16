// Shared ultra-quiet provenance primitives used across Timeline, Sidebar, Summary,
// WorkTracks, and the right Explorer panel:
// - Provider-native capabilities (sub-agent / Swarm / Workflow): monochrome line glyph
// - Aries standalone provider agents (worker / reviewer / side / compare): full-color provider logo
// - At most ONE 10px transparent hairline micro-badge per row — zero loud colored pills.

import { Bot, Users, Workflow } from 'lucide-react'
import type { ChildOrigin } from '@aries/core/subagents'
import { t } from '@/i18n'
import { cn } from '@/lib/utils'
import { Mark } from '../composer/marks'

export function ChildOriginMark({
  origin,
  provider,
  size = 13,
  className,
}: {
  origin: ChildOrigin
  provider?: string
  size?: number
  className?: string
}) {
  if (origin.nativeKind) {
    const Icon = origin.nativeKind === 'swarm' ? Users : origin.nativeKind === 'workflow' ? Workflow : Bot
    return (
      <span
        className={cn('flex shrink-0 items-center justify-center text-muted-foreground/80', className)}
        style={{ width: size, height: size }}
      >
        <Icon style={{ width: size, height: size }} strokeWidth={1.75} />
      </span>
    )
  }
  if (!provider) return null
  return (
    <span className={cn('flex shrink-0 items-center', className)}>
      <Mark provider={provider} size={size} />
    </span>
  )
}

export function ChildOriginBadge({ badge, className }: { badge?: string; className?: string }) {
  if (!badge) return null
  return (
    <span
      className={cn(
        'shrink-0 rounded border border-border/65 px-1 py-px text-[10px] leading-[13px] font-normal text-muted-foreground/85 select-none',
        className,
      )}
    >
      {t(badge)}
    </span>
  )
}
