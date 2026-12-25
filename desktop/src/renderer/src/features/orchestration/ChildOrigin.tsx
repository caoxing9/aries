import { Bot, Users, Workflow } from 'lucide-react'
import { cleanModelId } from '@aries/core/mentions'
import { type Provider } from '@aries/core/model'
import {
  type ChildNameFormatContext,
  type ChildOrigin,
  childNameContext,
  formatChildName,
  formatChildNameSegments,
  type UnifiedChild,
} from '@aries/core/subagents'
import { t } from '@/i18n'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useSettings } from '@/store/settings'
import { Mark } from '../composer/marks'

export function resolveChildFormatContext(child: UnifiedChild, providers: readonly Provider[]): ChildNameFormatContext {
  const providerLabel = providers.find((p) => p.id === child.provider)?.label ?? child.provider
  const rawModel = child.kind === 'worker' ? child.worker.model : child.subagent.model
  const modelLabel = rawModel ? cleanModelId(rawModel) : undefined
  return childNameContext(child, { providerLabel, modelLabel })
}

export function useFormattedChildName(
  source: { child: UnifiedChild } | { ctx: ChildNameFormatContext },
  formatOverride?: string,
): string {
  const savedFormat = useSettings((s) => s.subtaskNameFormat)
  const providers = useApp((s) => s.providers)
  const format = formatOverride ?? savedFormat
  const ctx = 'child' in source ? resolveChildFormatContext(source.child, providers) : source.ctx
  return formatChildName(ctx, format, t)
}

export function ChildDisplayTitle({
  child,
  ctx,
  format,
  className,
  title,
  mutedPrefix = true,
}: {
  child?: UnifiedChild
  ctx?: ChildNameFormatContext
  format?: string
  className?: string
  title?: string
  mutedPrefix?: boolean
}) {
  const savedFormat = useSettings((s) => s.subtaskNameFormat)
  const providers = useApp((s) => s.providers)
  const effectiveFormat = format ?? savedFormat
  const resolved = ctx ?? (child ? resolveChildFormatContext(child, providers) : null)
  if (!resolved) return null
  const segments = formatChildNameSegments(resolved, effectiveFormat, t)
  const full = title ?? segments.map((s) => s.text).join('')
  return (
    <span className={cn('min-w-0 truncate', className)} title={full}>
      {segments.map((seg, i) => {
        if (seg.kind === 'index') {
          return (
            <span
              key={i}
              className={cn(
                'font-mono text-[0.88em] font-medium tabular-nums',
                mutedPrefix ? 'text-muted-foreground/75' : 'opacity-75',
              )}
            >
              {seg.text}
            </span>
          )
        }
        if (seg.kind === 'meta' || seg.kind === 'sep') {
          return (
            <span key={i} className={cn('font-normal', mutedPrefix ? 'text-muted-foreground' : 'opacity-80')}>
              {seg.text}
            </span>
          )
        }
        return <span key={i}>{seg.text}</span>
      })}
    </span>
  )
}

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
