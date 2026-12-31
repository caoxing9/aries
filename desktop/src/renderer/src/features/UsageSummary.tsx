import { type Agent } from '@aries/core/model'
import { timeLabel } from '@aries/core/usage'
import { Activity, ChevronDown, ChevronRight, Eye, EyeOff, RotateCw } from 'lucide-react'
import { HoverCard } from 'radix-ui'
import { type ReactNode, useEffect, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { t, tf, useZh } from '@/i18n'
import { cn } from '@/lib/utils'
import { showPage, useApp } from '@/store/app'
import { updateSettings, type UsageDisplayMode, useSettings } from '@/store/settings'
import { ProviderMark } from './ProviderMark'
import { Mark } from './composer/marks'
import { readPlanLimits, usePlanLimits, usePlanReading } from './planLimits'
import {
  type AccountQuotaSummary,
  accountQuotaSummary,
  compactWindowParts,
  groupUsageByFamily,
  type ProviderUsage,
  type UsageFamilyGroup,
  type UsageWindow,
  windowRemainingPct,
} from './pages/records'
import {
  accountsInOrder,
  type ActiveProviderInfo,
  activeProvidersFor,
  partitionUsageFamilies,
  type ResolvedUsageFamily,
  resolveUsageFamilies,
  selectUsagePillEntries,
  shortAccountName,
  supervisedWorkersOf,
} from './usageSummaryModel'

const tone = (left: number) => (left < 10 ? 'text-destructive' : left < 25 ? 'text-warning' : 'text-success')
const fill = (left: number) => (left < 10 ? 'bg-destructive' : left < 25 ? 'bg-warning' : 'bg-success')
const BRANDED_FAMILIES = new Set(['claude', 'codex', 'antigravity', 'gemini', 'grok'])

function timeLeft(secs: number): string {
  const d = Math.floor(secs / 86_400)
  const h = Math.floor((secs % 86_400) / 3600)
  const m = Math.floor((secs % 3600) / 60)
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  return `${Math.max(1, m)}m`
}

function windowLabel(w: Pick<UsageWindow, 'id' | 'label' | 'kind' | 'group'>): string {
  const { group, cadence } = compactWindowParts(w)
  return group ? `${group} ${cadence}` : cadence
}

function QuotaReadout({ summary, compact }: { summary: AccountQuotaSummary; compact?: boolean }) {
  const parts: { tag: string; pct: number }[] = []
  if (summary.h5 !== null) parts.push({ tag: '5h', pct: summary.h5 })
  if (summary.d7 !== null) parts.push({ tag: '7d', pct: summary.d7 })
  if (!parts.length && summary.d30 !== null) parts.push({ tag: '30d', pct: summary.d30 })
  if (!parts.length && summary.effective !== null) {
    return (
      <span className={cn('font-mono tabular-nums', compact ? 'text-2xs' : 'text-xs', tone(summary.effective))}>
        {summary.effective}%
      </span>
    )
  }
  if (!parts.length) return <span className="font-mono text-2xs text-muted-foreground/50">—</span>

  return (
    <span className="inline-flex shrink-0 items-baseline gap-1 font-mono tabular-nums">
      {parts.map((part, i) => (
        <span key={part.tag} className="inline-flex items-baseline gap-0.5">
          {i > 0 && <span className="mr-0.5 text-2xs text-muted-foreground/45">/</span>}
          <span className={cn('text-(--fg-faint)', compact ? 'text-2xs' : 'text-2xs')}>{part.tag}</span>
          <span className={cn(compact ? 'text-2xs' : 'text-xs font-medium', tone(part.pct))}>{part.pct}%</span>
        </span>
      ))}
    </span>
  )
}

const NO_WORKERS: Agent[] = []

export function useFamilyReadings(): { groups: UsageFamilyGroup[]; now: number; readAt: number | null } {
  const [, tick] = useState(0)
  const agents = useApp((s) => s.providers)
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 60_000)
    return () => clearInterval(timer)
  }, [])
  const now = Date.now()
  const reading = usePlanReading()
  const raw = reading?.list ?? []
  const enabled = agents.length
    ? raw.filter((u) => {
        const known = agents.find((a) => a.id === u.id)
        return !known || known.enabled
      })
    : raw
  const groups = groupUsageByFamily(enabled, agents, now).filter((g) => g.summaryLeft !== null)
  return { groups, now, readAt: reading?.at ?? null }
}

export function toggleUsageShown(id: string): void {
  const hidden = useSettings.getState().hiddenUsage
  updateSettings({ hiddenUsage: hidden.includes(id) ? hidden.filter((x) => x !== id) : [...hidden, id] })
}

function WindowBarRow({
  label,
  left,
  trailing,
  wideLabel,
}: {
  label: string
  left: number
  trailing: string
  wideLabel?: boolean
}) {
  const pct = Math.round(left)
  return (
    <div className="flex items-center gap-2">
      <span
        className={cn(
          'shrink-0 truncate font-mono text-xs text-muted-foreground',
          wideLabel ? 'w-[100px]' : 'w-[56px]',
        )}
      >
        {label}
      </span>
      <span className="h-[5px] flex-1 overflow-hidden rounded-full bg-muted">
        <span className={cn('block h-full rounded-full', fill(pct))} style={{ width: `${pct}%` }} />
      </span>
      <span className={cn('w-9 text-right font-mono text-2xs tabular-nums', tone(pct))}>{pct}%</span>
      <span className="w-[54px] text-right font-mono text-2xs whitespace-nowrap text-(--fg-faint) tabular-nums">
        {trailing}
      </span>
    </div>
  )
}

function AccountWindows({
  acct,
  family,
  now,
  wideLabel,
}: {
  acct: ProviderUsage
  family: string
  now: number
  wideLabel: boolean
}) {
  const rows = acct.windows.flatMap((w) => {
    const rem = windowRemainingPct(w, now)
    if (!rem) return []
    const resetsIn = rem.resets && rem.resets > now ? timeLeft(Math.round((rem.resets - now) / 1000)) : ''
    const untouched = !resetsIn && rem.left >= 100 && family === 'antigravity'
    return [{ id: w.id, label: windowLabel(w), left: rem.left, trailing: resetsIn || (untouched ? t('Unused') : '') }]
  })
  if (!rows.length) {
    return <div className="truncate text-xs text-muted-foreground">{acct.error ?? '—'}</div>
  }
  return (
    <>
      {rows.map((r) => (
        <WindowBarRow key={r.id} label={r.label} left={r.left} trailing={r.trailing} wideLabel={wideLabel} />
      ))}
    </>
  )
}

function AccountHeading({
  acct,
  family,
  familyName,
  active,
}: {
  acct: ProviderUsage
  family: string
  familyName: string
  active: boolean
}) {
  return (
    <div className="flex min-w-0 items-center gap-1.5 text-xs">
      <Mark provider={acct.id} size={14} />
      <span className="min-w-0 truncate font-medium text-foreground">{shortAccountName(acct, family, familyName)}</span>
      {active && (
        <span className="shrink-0 rounded bg-success/12 px-1 py-px text-2xs font-medium text-success">
          {t('In use')}
        </span>
      )}
    </div>
  )
}

function FamilySection({
  item,
  now,
  wideLabel,
  hidden,
  activeMap,
  collapsible,
  onCollapse,
}: {
  item: ResolvedUsageFamily
  now: number
  wideLabel: boolean
  hidden: boolean
  activeMap: Map<string, ActiveProviderInfo>
  collapsible?: boolean
  onCollapse?: () => void
}) {
  const { group: g, focused } = item
  const multi = g.accounts.length > 1

  return (
    <div className={cn('flex flex-col gap-1.5 px-2', hidden ? 'py-1' : 'py-2')} data-testid="usage-family">
      <div className="flex items-center gap-1.5">
        {collapsible && onCollapse && (
          <button
            type="button"
            onClick={onCollapse}
            aria-expanded={true}
            className="flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            aria-label={g.name}
          >
            <ChevronDown className="size-(--icon-xs)" />
          </button>
        )}
        <ProviderMark family={g.family} size={14} />
        <span className={cn('shrink-0 text-sm font-semibold', hidden && 'font-normal text-(--fg-faint)')}>
          {g.name}
        </span>
        {!multi && activeMap.has(focused.id) && !hidden && (
          <span className="size-1.5 shrink-0 rounded-full bg-success" title={t('In use')} aria-hidden="true" />
        )}
        <div className="flex-1" />
        <button
          type="button"
          aria-label={hidden ? t('Show in top bar') : t('Hide from top bar')}
          title={hidden ? t('Show in top bar') : t('Hide from top bar')}
          aria-pressed={!hidden}
          onClick={() => toggleUsageShown(g.family)}
          data-testid="usage-toggle"
          className="flex size-6 shrink-0 cursor-default items-center justify-center rounded-md text-(--fg-faint) outline-hidden hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent [&_svg]:size-(--icon-sm)"
        >
          {hidden ? <EyeOff /> : <Eye />}
        </button>
      </div>
      {!hidden &&
        (multi ? (
          accountsInOrder(item).map((acct) => (
            <div key={acct.id} className="flex flex-col gap-1 pt-0.5" data-testid="usage-account">
              <AccountHeading acct={acct} family={g.family} familyName={g.name} active={activeMap.has(acct.id)} />
              <AccountWindows acct={acct} family={g.family} now={now} wideLabel={wideLabel} />
            </div>
          ))
        ) : (
          <AccountWindows acct={focused} family={g.family} now={now} wideLabel={wideLabel} />
        ))}
    </div>
  )
}

export function UsageSummary({ agent }: { agent?: Agent }) {
  useZh()
  const { groups, now, readAt } = useFamilyReadings()
  const loading = usePlanLimits((s) => s.loading)
  const byHand = useSettings((s) => s.usageRefreshEvery === 'manual')
  const supervisedWorkers = useApp(useShallow((s) => (agent ? supervisedWorkersOf(s.agents, agent.id) : NO_WORKERS)))
  const hidden = useSettings((s) => s.hiddenUsage)
  const mode = useSettings((s) => s.usageDisplayMode)
  const [expandedOthers, setExpandedOthers] = useState<Record<string, boolean>>({})

  const agentKey = agent?.id ?? ''
  useEffect(() => {
    setExpandedOthers({})
  }, [agentKey])

  const waitingToBeAsked = readAt === null && byHand
  if (!groups.length && !waitingToBeAsked) return null

  const activeMap = activeProvidersFor(agent, supervisedWorkers)
  const resolved = resolveUsageFamilies(groups, activeMap, now)
  const { primaryFamilies, otherFamilies } = partitionUsageFamilies(resolved, mode)
  const visiblePillEntries = selectUsagePillEntries(resolved, activeMap, hidden, mode, now)
  const hasGroupedWindows = resolved.some((r) =>
    r.group.accounts.some((a) => a.windows.some((w) => !!compactWindowParts(w).group)),
  )

  const setMode = (usageDisplayMode: UsageDisplayMode) => updateSettings({ usageDisplayMode })

  return (
    <HoverCard.Root openDelay={120} closeDelay={180}>
      <HoverCard.Trigger asChild>
        <div
          className="no-drag flex h-7 min-w-0 shrink items-center overflow-hidden rounded-full border bg-card"
          data-testid="usage-summary"
        >
          <button
            type="button"
            aria-label={visiblePillEntries.length ? undefined : t('Usage')}
            className="flex h-full min-w-0 cursor-default items-center gap-2 overflow-x-auto overflow-y-hidden rounded-full px-2.5 outline-hidden [scrollbar-width:none] focus-visible:ring-1 focus-visible:ring-ring [&::-webkit-scrollbar]:hidden"
          >
            {!visiblePillEntries.length && (
              <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground [&_svg]:size-(--icon-sm)">
                <Activity />
                {t('Usage')}
              </span>
            )}
            {visiblePillEntries.map(({ acct, family, familyName, summary }, idx) => {
              const branded = BRANDED_FAMILIES.has(family)
              const short = shortAccountName(acct, family, familyName)
              const label =
                acct.id === family || short.toLowerCase() === familyName.toLowerCase()
                  ? familyName
                  : `${familyName} · ${short}`
              return (
                <span key={acct.id} className="flex shrink-0 items-center gap-1.5" title={label}>
                  {idx > 0 && <span className="mr-0.5 h-3 w-px shrink-0 bg-border/80" />}
                  <Mark provider={acct.id} size={16} />
                  {branded ? (
                    <span className="sr-only">{label}</span>
                  ) : (
                    <span className="max-w-20 truncate text-xs font-medium">{acct.name}</span>
                  )}
                  <QuotaReadout summary={summary} />
                </span>
              )
            })}
          </button>
        </div>
      </HoverCard.Trigger>
      <HoverCard.Portal>
        <HoverCard.Content
          align="end"
          sideOffset={6}
          className={cn(
            'z-50 flex flex-col rounded-xl border bg-popover p-2 text-popover-foreground shadow-md outline-hidden data-[side=bottom]:slide-in-from-top-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95',
            hasGroupedWindows ? 'w-[344px]' : 'w-[312px]',
          )}
          data-testid="usage-details"
        >
          {resolved.length > 1 && (
            <>
              <div className="flex items-center justify-between gap-2 px-2 py-1">
                <span className="text-2xs font-medium text-(--fg-faint)">{t('Top bar')}</span>
                <div className="inline-flex rounded-md border bg-secondary/60 p-0.5">
                  <button
                    type="button"
                    aria-pressed={mode === 'conversation'}
                    data-testid="usage-mode-conversation"
                    onClick={() => setMode('conversation')}
                    className={cn(
                      'rounded-[4px] px-2 py-0.5 text-2xs transition-colors',
                      mode === 'conversation'
                        ? 'bg-background font-medium text-foreground shadow-2xs'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {t('Current chat')}
                  </button>
                  <button
                    type="button"
                    aria-pressed={mode === 'all'}
                    data-testid="usage-mode-all"
                    onClick={() => setMode('all')}
                    className={cn(
                      'rounded-[4px] px-2 py-0.5 text-2xs transition-colors',
                      mode === 'all'
                        ? 'bg-background font-medium text-foreground shadow-2xs'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {t('All selected')}
                  </button>
                </div>
              </div>
              <div className="mx-1 my-1 h-px bg-border/70" />
            </>
          )}
          {primaryFamilies.map((item) => {
            const fam = item.group.family
            return (
              <FamilySection
                key={fam}
                item={item}
                now={now}
                wideLabel={hasGroupedWindows}
                hidden={hidden.includes(fam)}
                activeMap={activeMap}
              />
            )
          })}
          {otherFamilies.length > 0 && (
            <>
              <div className="mx-1 my-1 h-px bg-border/70" />
              <div className="px-2 pt-1 pb-0.5 text-2xs font-medium text-(--fg-faint)">{t('Other providers')}</div>
              {otherFamilies.map((item) => {
                const fam = item.group.family
                const isExpanded = !!expandedOthers[fam]
                const isHidden = hidden.includes(fam)
                if (isExpanded) {
                  return (
                    <FamilySection
                      key={fam}
                      item={item}
                      now={now}
                      wideLabel={hasGroupedWindows}
                      hidden={isHidden}
                      activeMap={activeMap}
                      collapsible
                      onCollapse={() => setExpandedOthers((prev) => ({ ...prev, [fam]: false }))}
                    />
                  )
                }
                const g = item.group
                const accounts = g.accounts.length > 1 ? accountsInOrder(item) : []
                return (
                  <button
                    key={fam}
                    type="button"
                    aria-expanded={false}
                    onClick={() => setExpandedOthers((prev) => ({ ...prev, [fam]: true }))}
                    data-testid="usage-other"
                    className={cn(
                      'flex w-full cursor-default flex-col rounded-md px-2 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground',
                      isHidden && 'opacity-65',
                    )}
                  >
                    <span className="flex h-5 w-full items-center gap-1.5">
                      <ChevronRight className="size-(--icon-xs) shrink-0 text-(--fg-faint)" />
                      <ProviderMark family={fam} size={14} />
                      <span className="truncate font-medium text-foreground">{g.name}</span>
                      {isHidden && <EyeOff className="size-(--icon-xs) shrink-0 text-(--fg-faint)" />}
                      <span className="flex-1" />
                      {!accounts.length && <QuotaReadout summary={item.summary} compact />}
                    </span>
                    {accounts.map((acct) => (
                      <span key={acct.id} className="flex h-5 w-full items-center gap-1.5 pl-[18px]">
                        <Mark provider={acct.id} size={12} />
                        <span className="min-w-0 truncate">{shortAccountName(acct, fam, g.name)}</span>
                        <span className="flex-1" />
                        <QuotaReadout summary={accountQuotaSummary(acct, now)} compact />
                      </span>
                    ))}
                  </button>
                )
              })}
            </>
          )}
          {groups.length > 0 && <div className="mx-1 my-1.5 h-px bg-border" />}
          <Action icon={<Activity />} label={t('Open usage')} onClick={() => showPage('usage')} />
          <Action
            icon={<RotateCw className={cn(loading && 'animate-spin')} />}
            label={t('Refresh')}
            note={readAt === null ? undefined : tf('Updated {}', timeLabel(Math.floor(readAt / 1000)))}
            onClick={() => void readPlanLimits()}
          />
        </HoverCard.Content>
      </HoverCard.Portal>
    </HoverCard.Root>
  )
}

function Action({
  icon,
  label,
  note,
  onClick,
}: {
  icon: ReactNode
  label: string
  note?: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex h-8 w-full cursor-default items-center gap-2 rounded-md px-2 text-sm outline-hidden hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent [&_svg]:size-(--icon-sm) [&_svg]:text-muted-foreground"
    >
      {icon}
      <span>{label}</span>
      {note && <span className="ml-auto text-2xs text-(--fg-faint) tabular-nums">{note}</span>}
    </button>
  )
}
