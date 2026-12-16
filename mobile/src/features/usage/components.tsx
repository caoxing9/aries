// The Usage tab's pieces: the session logs' tiles, the tokens a day, the
// models; each provider's plan limits with their trend and resets.

import { useMemo, useState } from 'react'
import { ActivityIndicator, Alert, Pressable, Text, View } from 'react-native'
import Svg, { Polyline } from 'react-native-svg'
import { useCSSVariable } from 'uniwind'
import { Icon } from '@/components/Icon'
import { ProviderMark } from '@/components/ProviderMark'
import { Segmented } from '@/features/settings/ui'
import { useApp } from '@/lib/app'
import { t, tf } from '@/lib/i18n'
import { notify } from '@/lib/notice'
import {
  compact,
  compactWindowParts,
  currentWindow,
  dayLabel,
  dollars,
  forecast,
  groupUsageByFamily,
  hitRate,
  nowSecs,
  type Point,
  type ProviderUsage,
  type Range,
  type ResetOption,
  rfc3339,
  type Stats,
  timeLabel,
  type Totals,
  tokensTotal,
  type UsageFamilyGroup,
  type UsageWindow,
  windowEffectiveUsed,
  windowLength,
  windowRemainingPct,
} from './report'
import { limitKey, providerName, spendReset, useUsage } from './store'
import { WorkingMark } from '@/components/WorkingMark'

export function SectionTitle({ title, trailing }: { title: string; trailing?: React.ReactNode }) {
  return (
    <View className="flex-row items-center gap-2 px-5 pb-2">
      <Text className="flex-1 text-lg font-semibold text-foreground">{title}</Text>
      {trailing}
    </View>
  )
}

function Muted({ children }: { children: string }) {
  return <Text className="px-5 text-sm leading-5 text-muted-foreground">{children}</Text>
}

function Placeholder({ height }: { height: number }) {
  return <View className="mx-4 rounded-xl bg-card opacity-60" style={{ height }} />
}

// ---------------------------------------------------------------------------
// The computer's session logs

function Tile({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <View className="flex-1 gap-0.5 rounded-xl bg-card px-4 py-3">
      <Text className="text-xs text-muted-foreground" numberOfLines={1}>
        {label}
      </Text>
      <Text className="text-xl font-semibold text-foreground" numberOfLines={1} adjustsFontSizeToFit>
        {value}
      </Text>
      {!!note && (
        <Text className="text-[11px] text-faint" numberOfLines={1}>
          {note}
        </Text>
      )}
    </View>
  )
}

function TotalsGrid({ totals }: { totals: Totals }) {
  const k = totals.tokens
  const tiles: [string, string, string?][] = [
    [
      t('Est. cost'),
      dollars(totals.cost),
      totals.unpriced > 0 ? tf('{} tokens unpriced', compact(totals.unpriced)) : undefined,
    ],
    [t('Cache hit rate'), hitRate(k), tf('{} responses', totals.responses)],
    [t('Input'), compact(k.input)],
    [t('Output'), compact(k.output)],
    [t('Cache read'), compact(k.cacheRead)],
    [t('Cache write'), compact(k.cacheWrite)],
  ]
  const rows = [tiles.slice(0, 2), tiles.slice(2, 4), tiles.slice(4, 6)]
  return (
    <View className="mx-4 gap-2.5">
      {rows.map((row, i) => (
        <View key={i} className="flex-row gap-2.5">
          {row.map(([label, value, note]) => (
            <Tile key={label} label={label} value={value} note={note} />
          ))}
        </View>
      ))}
    </View>
  )
}

/** A bar a day, its tokens; a bar pressed says its day. */
function DaysChart({ stats, lastDay }: { stats: Stats; lastDay: number }) {
  const n = stats.days.length
  const [picked, setPicked] = useState(n - 1)
  const at = Math.min(picked, n - 1)
  const max = Math.max(...stats.days.map((d) => tokensTotal(d.tokens)), 1)
  const day = stats.days[at]
  const dayOf = (i: number) => lastDay - n + 1 + i
  return (
    <View className="mx-4 gap-2 rounded-xl bg-card p-4">
      <View className="flex-row items-baseline gap-2">
        <Text className="flex-1 text-xs font-medium text-muted-foreground uppercase">{t('Tokens per day')}</Text>
        {day && (
          <Text className="font-mono text-xs text-muted-foreground">
            {`${at === n - 1 ? t('Today') : dayLabel(dayOf(at))} · ${compact(tokensTotal(day.tokens))}${day.cost > 0 ? ` · ${dollars(day.cost)}` : ''}`}
          </Text>
        )}
      </View>
      <View className={`h-[120px] flex-row items-end ${n > 10 ? 'gap-[3px]' : 'gap-2'}`}>
        {stats.days.map((d, i) => {
          const v = tokensTotal(d.tokens)
          return (
            <Pressable
              key={i}
              onPress={() => setPicked(i)}
              className="h-full flex-1 justify-end"
              accessibilityLabel={`${dayLabel(dayOf(i))} · ${compact(v)}`}
              hitSlop={{ top: 8, bottom: 8 }}
            >
              <View
                className={`w-full rounded-t-[3px] ${i === at ? 'bg-primary' : 'bg-primary/45'}`}
                style={{ height: `${(v / max) * 100}%`, minHeight: v > 0 ? 2 : 0 }}
              />
            </Pressable>
          )
        })}
      </View>
      <View className="flex-row">
        <Text className="flex-1 text-[11px] text-faint">{dayLabel(dayOf(0))}</Text>
        <Text className="text-[11px] text-faint">{t('Today')}</Text>
      </View>
    </View>
  )
}

/** A model a row: its cost at the end, its tokens under its name. */
function ModelsCard({ stats }: { stats: Stats }) {
  if (!stats.models.length) return <Muted>{t('No sessions in this range')}</Muted>
  return (
    <View className="mx-4 overflow-hidden rounded-xl bg-card">
      {stats.models.map((m, i) => {
        const k = m.totals.tokens
        return (
          <View key={`${m.source}/${m.model}`}>
            {i > 0 && <View className="ml-4 h-px bg-border" />}
            <View className="flex-row items-center gap-3 px-4 py-3">
              <View className="flex-1 gap-0.5">
                <Text selectable className="font-mono text-sm text-foreground" numberOfLines={1}>
                  {m.model}
                </Text>
                <Text className="text-xs text-faint" numberOfLines={1}>
                  {tf('{} in · {} out · {} cached', compact(k.input), compact(k.output), hitRate(k))}
                </Text>
              </View>
              <Text className={`font-mono text-sm ${m.priced ? 'text-foreground' : 'text-muted-foreground'}`}>
                {m.priced ? dollars(m.totals.cost) : t('unpriced')}
              </Text>
            </View>
          </View>
        )
      })}
    </View>
  )
}

export function HistorySection() {
  const [range, setRange] = useState<Range>('month')
  const report = useUsage((s) => s.report)
  const reading = useUsage((s) => s.reading)
  const unavailable = useUsage((s) => s.reportUnavailable)
  const stats = report?.[range]
  return (
    // No title: the page is the computer's usage; a refresh shows as the page's own pull.
    <View className="mb-8 gap-3">
      <View className="mx-4">
        <Segmented<Range>
          value={range}
          onChange={setRange}
          choices={[
            { id: 'today', label: t('Today') },
            { id: 'week', label: t('7 days') },
            { id: 'month', label: t('30 days') },
          ]}
        />
      </View>
      {!report && unavailable && (
        <Muted>
          {t(
            'Session statistics come from Aries on the computer: pair with it there (not with the service alone) to see them',
          )}
        </Muted>
      )}
      {!report && !unavailable && reading && <Placeholder height={220} />}
      {!report && !unavailable && !reading && <Muted>{t('No session logs found')}</Muted>}
      {report && stats && (
        <>
          <TotalsGrid totals={stats.totals} />
          {range !== 'today' && <DaysChart key={range} stats={stats} lastDay={report.lastDay} />}
          <ModelsCard stats={stats} />
          <Text className="px-5 text-[11px] leading-4 text-faint">
            {t(
              'Cost is an estimate at API list prices, not your subscription bill. Models without a known price are left out of it',
            )}
          </Text>
        </>
      )}
    </View>
  )
}

// ---------------------------------------------------------------------------
// Plan limits

type BarTone = 'bg-destructive' | 'bg-warning' | 'bg-success' | 'bg-secondary'

const TREND_VAR: Record<BarTone, string> = {
  'bg-destructive': '--color-destructive',
  'bg-warning': '--color-warning',
  'bg-success': '--color-success',
  'bg-secondary': '--color-secondary',
}
const TREND_FALLBACK: Record<BarTone, string> = {
  'bg-destructive': '#b53333',
  'bg-warning': '#b7791f',
  'bg-success': '#3f8a5a',
  'bg-secondary': '#888888',
}

/** The window's readings over its span, drawn as a single SVG polyline. */
function Trend({
  points,
  resets,
  length,
  tone,
}: {
  points: Point[]
  resets: number | null
  length: number | null
  tone: BarTone
}) {
  const [width, setWidth] = useState(0)
  const strokeVar = useCSSVariable(TREND_VAR[tone])
  const stroke = typeof strokeVar === 'string' ? strokeVar : TREND_FALLBACK[tone]
  const H = 36
  const polylinePoints = useMemo(() => {
    if (width <= 0 || points.length < 2) return ''
    const first = points[0]?.at ?? 0
    const last = points[points.length - 1]?.at ?? 0
    const start = resets !== null && length !== null ? Math.min(resets - length, first) : first
    const end = Math.max(resets ?? last, last + 1)
    const span = end - start
    const pad = 1
    return points
      .map((p) => {
        const px = ((p.at - start) / span) * width
        const py = pad + (1 - Math.max(0, Math.min(100, p.pct)) / 100) * (H - pad * 2)
        return `${px.toFixed(1)},${py.toFixed(1)}`
      })
      .join(' ')
  }, [points, resets, length, width])
  return (
    <View
      className="border-b border-border"
      style={{ height: H }}
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
      accessibilityLabel={t('Use over this window')}
      accessibilityRole="image"
    >
      {width > 0 && polylinePoints.length > 0 && (
        <Svg width={width} height={H}>
          <Polyline
            points={polylinePoints}
            fill="none"
            stroke={stroke}
            strokeWidth={1.5}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </Svg>
      )}
    </View>
  )
}

const leftTone = (left: number) => (left < 10 ? 'text-destructive' : left < 25 ? 'text-warning' : 'text-success')
const leftBar = (left: number): BarTone => (left < 10 ? 'bg-destructive' : left < 25 ? 'bg-warning' : 'bg-success')

function compactLabel(w: UsageWindow): string {
  const { group, cadence } = compactWindowParts(w)
  return group ? `${group} ${cadence}` : cadence
}

function WindowRow({ w, points, family }: { w: UsageWindow; points: Point[]; family: string }) {
  const nowMs = Date.now()
  const now = nowSecs()
  const eff = windowEffectiveUsed(w, nowMs)
  const left = eff ? Math.round(Math.max(0, Math.min(100, 100 - eff.used))) : null
  const tone = left !== null ? leftTone(left) : 'text-muted-foreground'
  const bar = left !== null ? leftBar(left) : 'bg-secondary'
  const resets = w.resetsAt ? rfc3339(w.resetsAt) : null
  const activeReset = resets !== null && resets > now ? resets : null
  const untouched = eff !== null && activeReset === null && left !== null && left >= 100 && family === 'antigravity'
  const length = windowLength(w.id, w.label)
  const current = currentWindow(points, resets)
  const runsOut = eff !== null ? forecast(current, now, eff.used, resets, length) : null
  return (
    <View className="gap-1.5">
      <View className="flex-row items-baseline gap-2">
        <Text className="flex-1 text-sm text-foreground">{w.label}</Text>
        <Text className={`font-mono text-xs font-medium ${tone}`}>{left !== null ? tf('{}% left', left) : '—'}</Text>
      </View>
      <View
        className="h-1.5 overflow-hidden rounded-full bg-secondary"
        accessibilityRole="progressbar"
        accessibilityLabel={w.label}
        accessibilityValue={left !== null ? { min: 0, max: 100, now: left } : { min: 0, max: 100 }}
      >
        {left !== null && left > 0 && (
          <View
            className={`h-full rounded-full ${bar}`}
            style={{ width: `${left}%`, minWidth: left < 4 ? 4 : undefined }}
          />
        )}
      </View>
      {current.length >= 2 && <Trend points={current} resets={resets} length={length} tone={bar} />}
      {(activeReset !== null || untouched || runsOut !== null) && (
        <View className="flex-row flex-wrap gap-x-2">
          {activeReset !== null ? (
            <Text className="flex-1 text-[11px] text-faint">{tf('Resets {}', timeLabel(activeReset))}</Text>
          ) : untouched ? (
            <Text className="flex-1 text-[11px] text-faint">{t('Unused')}</Text>
          ) : null}
          {runsOut !== null && (
            <Text className="text-[11px] font-medium text-warning">
              {tf('At this pace, used up around {}', timeLabel(runsOut))}
            </Text>
          )}
        </View>
      )}
    </View>
  )
}

function WindowTile({
  w,
  points,
  family,
  defaultTrend,
}: {
  w: UsageWindow
  points: Point[]
  family: string
  defaultTrend: boolean
}) {
  const [expanded, setExpanded] = useState(defaultTrend)
  const nowMs = Date.now()
  const now = nowSecs()
  const eff = windowEffectiveUsed(w, nowMs)
  const left = eff ? Math.round(Math.max(0, Math.min(100, 100 - eff.used))) : null
  const tone = left !== null ? leftTone(left) : 'text-muted-foreground'
  const bar = left !== null ? leftBar(left) : 'bg-secondary'
  const resets = w.resetsAt ? rfc3339(w.resetsAt) : null
  const activeReset = resets !== null && resets > now ? resets : null
  const untouched = eff !== null && activeReset === null && left !== null && left >= 100 && family === 'antigravity'
  const length = windowLength(w.id, w.label)
  const current = currentWindow(points, resets)
  const runsOut = eff !== null ? forecast(current, now, eff.used, resets, length) : null
  const hasTrend = current.length >= 2

  return (
    <Pressable
      disabled={!hasTrend}
      onPress={() => setExpanded((v) => !v)}
      accessibilityRole={hasTrend ? 'button' : undefined}
      accessibilityState={hasTrend ? { expanded } : undefined}
      className="flex-1 gap-1.5 rounded-lg bg-secondary/45 px-2.5 py-2"
    >
      <View className="flex-row items-baseline justify-between gap-1.5">
        <Text className="flex-1 text-xs text-muted-foreground" numberOfLines={1}>
          {compactLabel(w)}
        </Text>
        <Text className={`font-mono text-xs font-semibold ${tone}`}>{left !== null ? `${left}%` : '—'}</Text>
      </View>
      <View
        className="h-1.5 overflow-hidden rounded-full bg-secondary"
        accessibilityRole="progressbar"
        accessibilityLabel={w.label}
        accessibilityValue={left !== null ? { min: 0, max: 100, now: left } : { min: 0, max: 100 }}
      >
        {left !== null && left > 0 && (
          <View
            className={`h-full rounded-full ${bar}`}
            style={{ width: `${left}%`, minWidth: left < 4 ? 4 : undefined }}
          />
        )}
      </View>
      {hasTrend && expanded && <Trend points={current} resets={resets} length={length} tone={bar} />}
      {(activeReset !== null || untouched || runsOut !== null) && (
        <View className="gap-0.5">
          {activeReset !== null ? (
            <Text className="text-[10.5px] text-faint" numberOfLines={1}>
              {tf('Resets {}', timeLabel(activeReset))}
            </Text>
          ) : untouched ? (
            <Text className="text-[10.5px] text-faint" numberOfLines={1}>
              {t('Unused')}
            </Text>
          ) : null}
          {runsOut !== null && (
            <Text className="text-[10.5px] font-medium text-warning" numberOfLines={1}>
              {tf('At this pace, used up around {}', timeLabel(runsOut))}
            </Text>
          )}
        </View>
      )}
    </Pressable>
  )
}

function ResetLine({ title, note, action }: { title: string; note?: string; action: React.ReactNode }) {
  return (
    <View className="flex-row items-center gap-2.5">
      <Icon sf="ticket" md="confirmation-number" size={15} color="muted-foreground" />
      <View className="flex-1">
        <Text className="text-sm text-foreground" numberOfLines={1}>
          {title}
        </Text>
        {!!note && <Text className="text-[11px] text-faint">{note}</Text>}
      </View>
      {action}
    </View>
  )
}

function SmallButton({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      className="rounded-full bg-secondary px-3 py-1.5 active:opacity-60"
    >
      <Text className="text-sm font-medium text-primary">{label}</Text>
    </Pressable>
  )
}

/** Spending a reset credit cannot be undone: said, and asked first. */
function confirmReset(provider: string, option: ResetOption): void {
  const name = providerName(provider)
  Alert.alert(
    t('Use a reset credit?'),
    (option.description ? `${option.description}\n\n` : '') +
      tf('This uses 1 of your {} {} reset credits ({}). It cannot be undone.', option.count, name, option.label),
    [
      { text: t('Cancel'), style: 'cancel' },
      { text: t('Use credit'), onPress: () => void spendReset(provider, option.creditId) },
    ],
  )
}

function AccountSection({
  usage,
  family,
  multi,
  index,
  defaultTrend,
}: {
  usage: ProviderUsage
  family: string
  multi: boolean
  index?: number
  defaultTrend: boolean
}) {
  const host = useUsage((s) => s.host)
  const history = useUsage((s) => s.history)
  const credits = useUsage((s) => s.credits?.find((c) => c.provider === usage.id))
  const busy = useUsage((s) => s.using === usage.id)
  const showResets = !!credits && (credits.available > 0 || !!credits.error)
  const useGrid = multi || usage.windows.length >= 3
  const pairs: UsageWindow[][] = []
  if (useGrid) {
    for (let i = 0; i < usage.windows.length; i += 2) pairs.push(usage.windows.slice(i, i + 2))
  }

  return (
    <View className="gap-3 p-4">
      <View className="flex-row items-center gap-2">
        {multi ? (
          <View className="h-5 min-w-5 items-center justify-center rounded-md bg-secondary px-1">
            <Text className="font-mono text-[11px] font-semibold text-muted-foreground">{index}</Text>
          </View>
        ) : (
          <ProviderMark family={family} size={18} badge={false} />
        )}
        <Text className="flex-1 text-base font-semibold text-foreground" numberOfLines={1}>
          {usage.name}
        </Text>
        {!!usage.plan && (
          <Text className="text-xs text-muted-foreground" numberOfLines={1}>
            {usage.plan}
          </Text>
        )}
      </View>
      {!!usage.error && <Text className="text-xs text-muted-foreground">{usage.error}</Text>}
      {useGrid ? (
        <View className="gap-2">
          {pairs.map((pair, rowIndex) => (
            <View key={rowIndex} className="flex-row gap-2">
              {pair.map((w) => (
                <WindowTile
                  key={w.id}
                  w={w}
                  points={history[limitKey(host, usage, w)] ?? []}
                  family={family}
                  defaultTrend={defaultTrend}
                />
              ))}
              {pair.length === 1 && <View className="flex-1" />}
            </View>
          ))}
        </View>
      ) : (
        usage.windows.map((w) => (
          <WindowRow key={w.id} w={w} points={history[limitKey(host, usage, w)] ?? []} family={family} />
        ))
      )}
      {showResets && (
        <View className="gap-2.5 border-t border-border pt-3">
          {!!credits.error && <Text className="text-[11px] text-faint">{tf('Resets: {}', credits.error)}</Text>}
          {credits.options
            .filter((o) => o.count > 0)
            .map((o) => {
              const expires = o.expiresAt ? rfc3339(o.expiresAt) : null
              return (
                <ResetLine
                  key={`${o.creditId ?? ''}${o.kind}${o.label}`}
                  title={`${o.label} × ${o.count}`}
                  note={expires !== null ? tf('expires {}', timeLabel(expires)) : undefined}
                  action={
                    busy ? (
                      <ActivityIndicator size="small" />
                    ) : (
                      <SmallButton label={t('Use')} onPress={() => confirmReset(usage.id, o)} />
                    )
                  }
                />
              )
            })}
        </View>
      )}
      {/* Claude Code's own account: its banked resets are Claude Code's to show and use, on the computer. */}
      {usage.id === 'claude' && (
        <View className="border-t border-border pt-3">
          <ResetLine
            title={t('Limit resets')}
            note={t('Claude Code shows how many are left and asks before using one')}
            action={
              <SmallButton
                label={t('Open')}
                onPress={() => notify('Run “claude /limit-reset” in a terminal on the computer')}
              />
            }
          />
        </View>
      )}
    </View>
  )
}

function FamilyUsageCard({ group }: { group: UsageFamilyGroup }) {
  const [onlyAvailable, setOnlyAvailable] = useState(false)
  const multi = group.accounts.length > 1
  const availableCount = group.healthyCount + group.lowCount
  const canFilter = multi && group.exhaustedCount > 0 && availableCount > 0
  const nowMs = Date.now()
  const indexed = group.accounts.map((usage, originalIndex) => ({ usage, originalIndex }))
  const accounts =
    onlyAvailable && canFilter
      ? indexed.filter(({ usage }) => {
          const lefts = usage.windows
            .map((w) => windowRemainingPct(w, nowMs)?.left)
            .filter((v): v is number => v !== undefined)
          return lefts.length > 0 && Math.min(...lefts) > 0
        })
      : indexed

  if (!multi) {
    return (
      <View className="mx-4 overflow-hidden rounded-xl bg-card">
        <AccountSection usage={group.accounts[0]} family={group.family} multi={false} defaultTrend />
      </View>
    )
  }

  return (
    <View className="mx-4 overflow-hidden rounded-xl bg-card">
      <View className="flex-row flex-wrap items-center gap-2 border-b border-border px-4 py-3">
        <ProviderMark family={group.family} size={18} badge={false} />
        <Text className="text-base font-semibold text-foreground">{group.name}</Text>
        <View className="rounded-full bg-secondary px-2 py-0.5">
          <Text className="text-[11px] font-medium text-muted-foreground">
            {tf('{} accounts', group.accounts.length)}
          </Text>
        </View>
        {availableCount > 0 && (
          <View className="rounded-full bg-success/15 px-2 py-0.5">
            <Text className="text-[11px] font-medium text-success">{tf('{} available', availableCount)}</Text>
          </View>
        )}
        {group.exhaustedCount > 0 && (
          <View className="rounded-full bg-destructive/15 px-2 py-0.5">
            <Text className="text-[11px] font-medium text-destructive">{tf('{} exhausted', group.exhaustedCount)}</Text>
          </View>
        )}
        {canFilter && (
          <Pressable
            onPress={() => setOnlyAvailable((v) => !v)}
            accessibilityRole="button"
            accessibilityState={{ selected: onlyAvailable }}
            className={`ml-auto rounded-full px-2.5 py-1 ${onlyAvailable ? 'bg-primary' : 'bg-secondary'}`}
          >
            <Text
              className={`text-[11px] font-medium ${onlyAvailable ? 'text-primary-foreground' : 'text-foreground'}`}
            >
              {t('Available only')}
            </Text>
          </Pressable>
        )}
      </View>
      {accounts.map(({ usage: u, originalIndex }, i) => (
        <View key={u.id}>
          {i > 0 && <View className="h-px bg-border" />}
          <AccountSection
            usage={u}
            family={group.family}
            multi
            index={originalIndex + 1}
            defaultTrend={group.accounts.length <= 2}
          />
        </View>
      ))}
    </View>
  )
}

export function LimitsSection() {
  const limits = useUsage((s) => s.limits)
  const error = useUsage((s) => s.limitsError)
  const loading = useUsage((s) => s.loadingLimits)
  const agents = useApp((s) => s.providers)
  // Exclude explicitly disabled agents while preserving plugin-contributed quota entries.
  const groups = useMemo(() => {
    if (!limits) return null
    const list = agents.length
      ? limits.filter((u) => {
          const known = agents.find((a) => a.id === u.id)
          return !known || known.enabled
        })
      : limits
    return groupUsageByFamily(list, agents)
  }, [limits, agents])
  return (
    <View className="mb-8 gap-3">
      <SectionTitle title={t('Plan limits')} trailing={loading && groups ? <WorkingMark size={16} /> : undefined} />
      {!groups && <Placeholder height={140} />}
      {groups && groups.length === 0 && <Muted>{error ?? t('No usage reported by your providers')}</Muted>}
      {groups?.map((g) => (
        <FamilyUsageCard key={g.family} group={g} />
      ))}
    </View>
  )
}
