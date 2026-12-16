// What is left of each active account's 5h and 7d limits, at the top right:
// each concrete account uses Aries's native `<Mark />` (which automatically adds
// a 2-letter corner alias badge when sibling accounts exist in the same family)
// beside its `5h` / `7d` remaining percentages. No cryptic count badges (`×2`,
// `+1`, `2/6`).
//
// Context-aware for single-account and cross-provider workflows:
// - When the open conversation (plus its supervised workers / handoff trail) uses
//   accounts that report usage, the pill shows those concrete accounts (up to 3,
//   with `···` when this conversation itself uses more) and the HoverCard expands
//   those active families while folding unused providers into compact 1-line rows.
// - Inside an expanded multi-account family, 2+ in-use accounts appear as direct
//   named tabs (`Parker`, `Work-01`, `Other ▾`) so switching takes one click with
//   zero guesswork; a single in-use (or default) account uses a plain `Name ▾`
//   dropdown.
// - When no active conversation matches any usage entry, falls back to showing
//   each enabled family's default account.

import { type Agent, providerTrailOf, supervisedWorkersOf } from '@aries/core/model'
import { Activity, Check, ChevronDown, ChevronRight, ChevronUp, Eye, EyeOff, RotateCw } from 'lucide-react'
import { HoverCard } from 'radix-ui'
import { type ReactNode, useEffect, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { t, useZh } from '@/i18n'
import { cn } from '@/lib/utils'
import { showPage, useApp } from '@/store/app'
import { updateSettings, useSettings } from '@/store/settings'
import { ProviderMark } from './ProviderMark'
import { useLimits } from './composer/bars'
import { Mark } from './composer/marks'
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

const tone = (left: number) => (left < 10 ? 'text-destructive' : left < 25 ? 'text-warning' : 'text-success')
const fill = (left: number) => (left < 10 ? 'bg-destructive' : left < 25 ? 'bg-warning' : 'bg-success')
const BRANDED_FAMILIES = new Set(['claude', 'codex', 'antigravity', 'gemini', 'grok'])
const MAX_PILL_ITEMS = 3

/** `3d 4h`, `2h 5m`, `7m`. */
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

/** Avoids repeating the family name inside its own account switcher chip (`Antigravity` + `默认`, `Codex` + `Work`). */
function shortAccountName(acct: ProviderUsage, family: string, familyName: string): string {
  const trimmed = acct.name.trim()
  if (
    acct.id === family &&
    (trimmed.toLowerCase() === familyName.toLowerCase() ||
      trimmed.startsWith(`${familyName}（`) ||
      trimmed.startsWith(`${familyName} (`))
  ) {
    return t('Default')
  }
  const prefix = `${familyName} `
  if (trimmed.length > prefix.length && trimmed.toLowerCase().startsWith(prefix.toLowerCase())) {
    return trimmed.slice(prefix.length).trim()
  }
  return trimmed
}

/** Compact inline `5h XX% / 7d XX%` readout (omits whichever window does not exist on the provider). */
function QuotaReadout({ summary, compact }: { summary: AccountQuotaSummary; compact?: boolean }) {
  const parts: { tag: string; pct: number }[] = []
  if (summary.h5 !== null) parts.push({ tag: '5h', pct: summary.h5 })
  if (summary.d7 !== null) parts.push({ tag: '7d', pct: summary.d7 })
  if (!parts.length && summary.d30 !== null) parts.push({ tag: '30d', pct: summary.d30 })
  if (!parts.length && summary.effective !== null) {
    return (
      <span className={cn('font-mono tabular-nums', compact ? 'text-[11px]' : 'text-[12px]', tone(summary.effective))}>
        {summary.effective}%
      </span>
    )
  }
  if (!parts.length) return <span className="font-mono text-[11px] text-muted-foreground/50">—</span>

  return (
    <span className="inline-flex shrink-0 items-baseline gap-1 font-mono tabular-nums">
      {parts.map((part, i) => (
        <span key={part.tag} className="inline-flex items-baseline gap-0.5">
          {i > 0 && <span className="mr-0.5 text-[10px] text-muted-foreground/45">/</span>}
          <span className={cn('text-(--fg-faint)', compact ? 'text-[10px]' : 'text-[10.5px]')}>{part.tag}</span>
          <span className={cn(compact ? 'text-[11px]' : 'text-[12px] font-medium', tone(part.pct))}>{part.pct}%</span>
        </span>
      ))}
    </span>
  )
}

interface ActiveProviderInfo {
  model?: string
  running: boolean
  isMain: boolean
}

const NO_WORKERS: Agent[] = []

/** Providers currently used by the open conversation, its supervised workers, and its handoff trail. */
function activeProvidersFor(agent: Agent | undefined, supervisedWorkers: Agent[]): Map<string, ActiveProviderInfo> {
  const map = new Map<string, ActiveProviderInfo>()
  if (!agent) return map
  const add = (provider: string | undefined, info: ActiveProviderInfo) => {
    if (!provider) return
    const prev = map.get(provider)
    if (!prev) map.set(provider, info)
    else if (info.running && !prev.running) map.set(provider, { ...prev, running: true })
  }
  const isBusy = (status: string) => status === 'running' || status === 'initializing'
  add(agent.provider, { model: agent.model, running: isBusy(agent.status), isMain: true })

  const workers = [...supervisedWorkers].sort((a, b) => {
    const rb = isBusy(b.status) ? 1 : 0
    const ra = isBusy(a.status) ? 1 : 0
    if (rb !== ra) return rb - ra
    return b.updatedAt.localeCompare(a.updatedAt)
  })
  for (const w of workers) {
    add(w.provider, { model: w.model, running: isBusy(w.status), isMain: false })
  }

  for (const item of [...providerTrailOf(agent)].reverse()) {
    add(item.provider, { model: item.model, running: false, isMain: false })
  }
  return map
}

function useFamilyReadings(): { groups: UsageFamilyGroup[]; now: number } {
  const [, tick] = useState(0)
  const agents = useApp((s) => s.providers)
  useEffect(() => {
    const off = useLimits.subscribe(() => tick((n) => n + 1))
    // Each minute, for the time left.
    const timer = setInterval(() => tick((n) => n + 1), 60_000)
    return () => {
      off()
      clearInterval(timer)
    }
  }, [])
  const now = Date.now()
  const raw = useLimits.get()
  const enabled = agents.length
    ? raw.filter((u) => {
        const known = agents.find((a) => a.id === u.id)
        return !known || known.enabled
      })
    : raw
  const groups = groupUsageByFamily(enabled, agents, now).filter((g) => g.summaryLeft !== null)
  return { groups, now }
}

/** Takes a family out of the pill, or brings it back. */
function toggleShown(id: string) {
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
          'shrink-0 truncate font-mono text-[11.5px] text-muted-foreground',
          wideLabel ? 'w-[100px]' : 'w-[56px]',
        )}
      >
        {label}
      </span>
      <span className="h-[5px] flex-1 overflow-hidden rounded-full bg-muted">
        <span className={cn('block h-full rounded-full', fill(pct))} style={{ width: `${pct}%` }} />
      </span>
      <span className={cn('w-9 text-right font-mono text-[11.5px] tabular-nums', tone(pct))}>{pct}%</span>
      <span className="w-[54px] text-right font-mono text-[11px] whitespace-nowrap text-(--fg-faint) tabular-nums">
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
    return <div className="truncate text-[11.5px] text-muted-foreground">{acct.error ?? '—'}</div>
  }
  return (
    <>
      {rows.map((r) => (
        <WindowBarRow key={r.id} label={r.label} left={r.left} trailing={r.trailing} wideLabel={wideLabel} />
      ))}
    </>
  )
}

interface ResolvedFamily {
  group: UsageFamilyGroup
  focused: ProviderUsage
  summary: AccountQuotaSummary
  activeIds: string[]
}

function FamilySection({
  item,
  now,
  wideLabel,
  hidden,
  activeMap,
  pickerOpen,
  onTogglePicker,
  onSelectAccount,
  collapsible,
  onCollapse,
}: {
  item: ResolvedFamily
  now: number
  wideLabel: boolean
  hidden: boolean
  activeMap: Map<string, ActiveProviderInfo>
  pickerOpen: boolean
  onTogglePicker: () => void
  onSelectAccount: (acctId: string) => void
  collapsible?: boolean
  onCollapse?: () => void
}) {
  const { group: g, focused, activeIds } = item
  const multi = g.accounts.length > 1
  const multiActive = activeIds.length > 1
  const focusedActive = activeMap.has(focused.id)
  const activeAccounts = activeIds
    .map((id) => g.accounts.find((a) => a.id === id))
    .filter((a): a is ProviderUsage => !!a)
  const hasInactiveAccounts = g.accounts.length > activeAccounts.length
  const sortedAccounts = multi
    ? [...g.accounts].sort((a, b) => {
        const ai = activeIds.indexOf(a.id)
        const bi = activeIds.indexOf(b.id)
        if (ai !== -1 && bi !== -1) return ai - bi
        if (ai !== -1) return -1
        if (bi !== -1) return 1
        return 0
      })
    : g.accounts

  return (
    <div className={cn('flex flex-col gap-1.5 px-2', hidden ? 'py-1' : 'py-2')}>
      <div className="flex items-center gap-1.5">
        {collapsible && onCollapse && (
          <button
            type="button"
            onClick={onCollapse}
            aria-expanded={true}
            className="flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            aria-label={g.name}
          >
            <ChevronDown className="size-3" />
          </button>
        )}
        <ProviderMark family={g.family} size={14} />
        <span className={cn('shrink-0 text-[13px] font-semibold', hidden && 'font-normal text-(--fg-faint)')}>
          {g.name}
        </span>
        {!multi && focusedActive && !hidden && (
          <span className="size-1.5 shrink-0 rounded-full bg-success" title={t('In use')} aria-hidden="true" />
        )}
        {multi && !multiActive && !hidden && (
          <button
            type="button"
            onClick={onTogglePicker}
            title={t('Switch account')}
            aria-expanded={pickerOpen}
            className="flex min-w-0 max-w-[144px] items-center gap-1 rounded-md border border-border/70 bg-secondary/70 px-1.5 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent"
          >
            {focusedActive && <span className="size-1.5 shrink-0 rounded-full bg-success" />}
            <span className="truncate">{shortAccountName(focused, g.family, g.name)}</span>
            {pickerOpen ? (
              <ChevronUp className="size-3 shrink-0 text-muted-foreground" />
            ) : (
              <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
            )}
          </button>
        )}
        <div className="flex-1" />
        <button
          type="button"
          aria-label={hidden ? t('Show in top bar') : t('Hide from top bar')}
          title={hidden ? t('Show in top bar') : t('Hide from top bar')}
          aria-pressed={!hidden}
          onClick={() => toggleShown(g.family)}
          data-testid="usage-toggle"
          className="flex size-6 shrink-0 cursor-default items-center justify-center rounded-md text-(--fg-faint) outline-hidden hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent [&_svg]:size-3.5"
        >
          {hidden ? <EyeOff /> : <Eye />}
        </button>
      </div>
      {/* When this conversation actively uses 2+ accounts in the same family, show direct named tabs (no cryptic "2/6"). */}
      {multiActive && !hidden && (
        <div className="flex flex-wrap items-center gap-1">
          {activeAccounts.map((acct) => {
            const selected = acct.id === focused.id
            return (
              <button
                key={acct.id}
                type="button"
                aria-pressed={selected}
                onClick={() => onSelectAccount(acct.id)}
                className={cn(
                  'flex max-w-[120px] items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] transition-colors',
                  selected
                    ? 'border-foreground/20 bg-secondary font-medium text-foreground'
                    : 'border-transparent bg-secondary/45 text-muted-foreground hover:bg-accent hover:text-foreground',
                )}
              >
                <span className="size-1.5 shrink-0 rounded-full bg-success" />
                <span className="truncate">{shortAccountName(acct, g.family, g.name)}</span>
              </button>
            )
          })}
          {hasInactiveAccounts && (
            <button
              type="button"
              onClick={onTogglePicker}
              aria-expanded={pickerOpen}
              className={cn(
                'flex max-w-[120px] items-center gap-0.5 rounded-md border px-1.5 py-0.5 text-[11px] transition-colors',
                !focusedActive
                  ? 'border-foreground/20 bg-secondary font-medium text-foreground'
                  : 'border-transparent text-muted-foreground hover:bg-accent hover:text-foreground',
              )}
            >
              <span className="truncate">
                {!focusedActive ? shortAccountName(focused, g.family, g.name) : t('Other')}
              </span>
              {pickerOpen ? <ChevronUp className="size-3 shrink-0" /> : <ChevronDown className="size-3 shrink-0" />}
            </button>
          )}
        </div>
      )}
      {pickerOpen && !hidden && (
        <div className="scroll-thin flex max-h-40 flex-col gap-0.5 overflow-y-auto rounded-lg border bg-secondary/40 p-1">
          {sortedAccounts.map((acct) => {
            const isSelected = acct.id === focused.id
            const isActive = activeMap.has(acct.id)
            const acctSummary = accountQuotaSummary(acct, now, activeMap.get(acct.id)?.model)
            return (
              <button
                key={acct.id}
                type="button"
                aria-pressed={isSelected}
                onClick={() => onSelectAccount(acct.id)}
                className={cn(
                  'flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[11.5px] transition-colors hover:bg-accent',
                  isSelected && 'bg-accent/80 font-medium',
                )}
              >
                <Check className={cn('size-3 shrink-0', isSelected ? 'opacity-100' : 'opacity-0')} />
                <Mark provider={acct.id} size={13} />
                <span className="min-w-0 flex-1 truncate">{shortAccountName(acct, g.family, g.name)}</span>
                {isActive && (
                  <span className="shrink-0 rounded bg-success/12 px-1 py-px text-[9.5px] font-medium text-success">
                    {t('In use')}
                  </span>
                )}
                <QuotaReadout summary={acctSummary} compact />
              </button>
            )
          })}
        </div>
      )}
      {!hidden && <AccountWindows acct={focused} family={g.family} now={now} wideLabel={wideLabel} />}
    </div>
  )
}

interface PillEntry {
  acct: ProviderUsage
  family: string
  familyName: string
  summary: AccountQuotaSummary
}

export function UsageSummary({ agent }: { agent?: Agent }) {
  useZh()
  const { groups, now } = useFamilyReadings()
  const supervisedWorkers = useApp(useShallow((s) => (agent ? supervisedWorkersOf(s.agents, agent.id) : NO_WORKERS)))
  const hidden = useSettings((s) => s.hiddenUsage)
  const [selectedByFamily, setSelectedByFamily] = useState<Record<string, string>>({})
  const [pickerFamily, setPickerFamily] = useState<string | null>(null)
  const [expandedOthers, setExpandedOthers] = useState<Record<string, boolean>>({})

  const agentKey = agent?.id ?? ''
  useEffect(() => {
    setSelectedByFamily({})
    setPickerFamily(null)
    setExpandedOthers({})
  }, [agentKey])

  if (!groups.length) return null

  const activeMap = activeProvidersFor(agent, supervisedWorkers)
  const activeOrder = [...activeMap.keys()]

  const resolved: ResolvedFamily[] = groups.map((group) => {
    const activeIds = group.accounts
      .filter((a) => activeMap.has(a.id) && accountQuotaSummary(a, now, activeMap.get(a.id)?.model).effective !== null)
      .map((a) => a.id)
      .sort((a, b) => activeOrder.indexOf(a) - activeOrder.indexOf(b))
    const defaultAcct =
      (activeIds.length ? group.accounts.find((a) => a.id === activeIds[0]) : undefined) ??
      group.accounts.find((a) => accountQuotaSummary(a, now).effective !== null) ??
      group.accounts[0]
    const manualId = selectedByFamily[group.family]
    const focused = (manualId ? group.accounts.find((a) => a.id === manualId) : undefined) ?? defaultAcct
    const model = activeMap.get(focused.id)?.model
    const summary = accountQuotaSummary(focused, now, model)
    return { group, focused, summary, activeIds }
  })

  const activeFamilies = resolved.filter((r) => r.activeIds.length > 0)
  const hasActiveMatch = activeFamilies.length > 0
  const primaryFamilies = hasActiveMatch ? activeFamilies : resolved
  const otherFamilies = hasActiveMatch ? resolved.filter((r) => r.activeIds.length === 0) : []

  // Top-bar pill shows concrete accounts directly using `<Mark />` (with native corner alias badges
  // when sibling accounts share a family): zero `×2` or `+1` mystery numbers.
  const allPillEntries: PillEntry[] = hasActiveMatch
    ? activeOrder.flatMap((providerId) => {
        const fam = resolved.find((r) => r.group.accounts.some((a) => a.id === providerId))
        if (!fam || hidden.includes(fam.group.family)) return []
        const acct = fam.group.accounts.find((a) => a.id === providerId)
        if (!acct) return []
        const summary = accountQuotaSummary(acct, now, activeMap.get(acct.id)?.model)
        if (summary.effective === null) return []
        return [{ acct, family: fam.group.family, familyName: fam.group.name, summary }]
      })
    : resolved
        .filter((r) => !hidden.includes(r.group.family))
        .flatMap((r) => {
          if (r.summary.effective !== null) {
            return [{ acct: r.focused, family: r.group.family, familyName: r.group.name, summary: r.summary }]
          }
          const valid = r.group.accounts.find((a) => accountQuotaSummary(a, now).effective !== null)
          if (!valid) return []
          return [
            { acct: valid, family: r.group.family, familyName: r.group.name, summary: accountQuotaSummary(valid, now) },
          ]
        })

  const visiblePillEntries = allPillEntries.slice(0, MAX_PILL_ITEMS)
  const hasPillOverflow = allPillEntries.length > MAX_PILL_ITEMS
  const hasGroupedWindows = resolved.some((r) => r.focused.windows.some((w) => !!compactWindowParts(w).group))

  return (
    <HoverCard.Root
      openDelay={120}
      closeDelay={180}
      onOpenChange={(open) => {
        if (!open) setPickerFamily(null)
      }}
    >
      <HoverCard.Trigger asChild>
        <div
          className="no-drag flex h-7 min-w-0 shrink items-center overflow-hidden rounded-full border bg-card"
          data-testid="usage-summary"
        >
          <button
            type="button"
            aria-label={visiblePillEntries.length ? undefined : t('Usage')}
            className="flex h-full min-w-0 cursor-default items-center gap-2 overflow-hidden rounded-full px-2.5 outline-hidden focus-visible:ring-1 focus-visible:ring-ring"
          >
            {!visiblePillEntries.length && (
              // Every plan taken out: the pill stays, as a way back to them.
              <span className="flex shrink-0 items-center gap-1.5 text-[12px] text-muted-foreground [&_svg]:size-3.5">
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
                  <Mark provider={acct.id} size={15} />
                  {branded ? (
                    <span className="sr-only">{label}</span>
                  ) : (
                    <span className="max-w-20 truncate text-[12px] font-medium">{acct.name}</span>
                  )}
                  <QuotaReadout summary={summary} />
                </span>
              )
            })}
            {hasPillOverflow && (
              <span className="flex shrink-0 items-center gap-1.5 text-(--fg-faint)" title={t('More')}>
                <span className="h-3 w-px shrink-0 bg-border/80" />
                <span className="font-mono text-[11px] leading-none tracking-tight">···</span>
              </span>
            )}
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
                pickerOpen={pickerFamily === fam}
                onTogglePicker={() => setPickerFamily((prev) => (prev === fam ? null : fam))}
                onSelectAccount={(acctId) => {
                  setSelectedByFamily((prev) => ({ ...prev, [fam]: acctId }))
                  setPickerFamily(null)
                }}
              />
            )
          })}
          {otherFamilies.length > 0 && (
            <>
              <div className="mx-1 my-1 h-px bg-border/70" />
              <div className="px-2 pt-1 pb-0.5 text-[10.5px] font-medium text-(--fg-faint)">{t('Other providers')}</div>
              {otherFamilies.map((item) => {
                const fam = item.group.family
                const isExpanded = !!expandedOthers[fam]
                if (isExpanded) {
                  return (
                    <FamilySection
                      key={fam}
                      item={item}
                      now={now}
                      wideLabel={hasGroupedWindows}
                      hidden={hidden.includes(fam)}
                      activeMap={activeMap}
                      pickerOpen={pickerFamily === fam}
                      onTogglePicker={() => setPickerFamily((prev) => (prev === fam ? null : fam))}
                      onSelectAccount={(acctId) => {
                        setSelectedByFamily((prev) => ({ ...prev, [fam]: acctId }))
                        setPickerFamily(null)
                      }}
                      collapsible
                      onCollapse={() => {
                        setExpandedOthers((prev) => ({ ...prev, [fam]: false }))
                        if (pickerFamily === fam) setPickerFamily(null)
                      }}
                    />
                  )
                }
                const g = item.group
                return (
                  <button
                    key={fam}
                    type="button"
                    aria-expanded={false}
                    onClick={() => setExpandedOthers((prev) => ({ ...prev, [fam]: true }))}
                    className="flex h-7 w-full cursor-default items-center gap-1.5 rounded-md px-2 text-left text-[12px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <ChevronRight className="size-3 shrink-0 text-(--fg-faint)" />
                    <ProviderMark family={fam} size={13} />
                    <span className="truncate font-medium text-foreground">{g.name}</span>
                    <span className="flex-1" />
                    <QuotaReadout summary={item.summary} compact />
                  </button>
                )
              })}
            </>
          )}
          <div className="mx-1 my-1.5 h-px bg-border" />
          <Action icon={<Activity />} label={t('Open usage')} onClick={() => showPage('usage')} />
          <Action icon={<RotateCw />} label={t('Refresh')} onClick={() => useLimits.refresh()} />
        </HoverCard.Content>
      </HoverCard.Portal>
    </HoverCard.Root>
  )
}

/** A row at the card's foot, as a menu's item. */
function Action({ icon, label, onClick }: { icon: ReactNode; label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex h-8 w-full cursor-default items-center gap-2 rounded-md px-2 text-[13px] outline-hidden hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent [&_svg]:size-3.5 [&_svg]:text-muted-foreground"
    >
      {icon}
      <span>{label}</span>
    </button>
  )
}
