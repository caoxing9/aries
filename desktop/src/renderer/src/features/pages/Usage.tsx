// Usage: what the agents used on this computer, from their own session logs
// (tokens, cache, an API-price estimate, by model and by day; read by the
// main process, `src/main/usageScan.ts`), and the plan limits the service
// reports, each with its trend over the window, when it resets, and when it
// runs out at the pace so far; a provider's banked limit resets, each used
// after asking.

import { Activity, AlertCircle, ArrowDown, Download, Info, RotateCw, Ticket } from 'lucide-react'
import { HoverCard } from 'radix-ui'
import { type ReactNode, useEffect, useState } from 'react'
import { create } from 'zustand'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { t, tf, useZh } from '@/i18n'
import { registerCommands, registerPage } from '@/lib/registry'
import { cn } from '@/lib/utils'
import { client, notify, onConnected, showPage, useApp } from '@/store/app'
import {
  cacheHitRate,
  compact,
  currentWindow,
  dayLabel,
  dollars,
  forecast,
  type LimitHistory,
  nowSecs,
  type Point,
  type Range,
  recordLimit,
  type Report,
  reportFromJson,
  rfc3339,
  type Stats,
  timeLabel,
  type Tokens,
  type Totals,
  tokensTotal,
  windowLength,
} from '../../../../shared/usage'
import { ProviderMark } from '../ProviderMark'
import { useHosts } from '../hosts/store'
import {
  compactWindowParts,
  groupUsageByFamily,
  type ProviderUsage,
  type UsageColumn,
  type UsageFamilyGroup,
  type UsageWindow,
  usageOf,
  windowEffectiveUsed,
  windowRemainingPct,
} from './records'
import { loadAgentUpdate, updateAgent, usePages } from './store'
import { Segmented, Spinner } from '@/components/blocks'
import { SectionCard, TitledPage, SectionLabel } from './frame'
import claudeSvg from './icons/claude.svg?raw'
import codexSvg from './icons/codex.svg?raw'

type Json = Record<string, unknown>

interface ResetOption {
  creditId?: string
  kind: string
  label: string
  description?: string
  count: number
  expiresAt?: string
}

interface ResetCredits {
  provider: string
  available: number
  options: ResetOption[]
  error?: string
}

interface UsageState {
  /** The plan limits, as the service reports them; `null` until it said. */
  limits: ProviderUsage[] | null
  limitsError?: string
  /** This computer's session logs. */
  report: Report | null
  reading: boolean
  credits: ResetCredits[] | null
  /** The provider whose reset is being spent. */
  using: string | null
  history: LimitHistory
}

const HISTORY = 'aries.usageHistory'

function loadHistory(): LimitHistory {
  try {
    const v = JSON.parse(localStorage.getItem(HISTORY) ?? '{}') as unknown
    return v && typeof v === 'object' ? (v as LimitHistory) : {}
  } catch {
    return {}
  }
}

const useUsage = create<UsageState>(() => ({
  limits: null,
  report: null,
  reading: false,
  credits: null,
  using: null,
  history: loadHistory(),
}))

const limitKey = (p: ProviderUsage, w: UsageWindow) => `${p.id}/${w.id}`

/** Keeps a reading of each window the service reported, for the trend and the forecast. */
function recordLimits(list: ProviderUsage[]): void {
  const history = structuredClone(useUsage.getState().history)
  const now = nowSecs()
  let changed = false
  for (const p of list)
    for (const w of p.windows)
      if (w.used !== undefined)
        changed = recordLimit(history, limitKey(p, w), now, w.used, w.resetsAt ? rfc3339(w.resetsAt) : null) || changed
  if (!changed) return
  localStorage.setItem(HISTORY, JSON.stringify(history))
  useUsage.setState({ history })
}

async function loadLimits(): Promise<void> {
  try {
    // Each provider is asked on its own, some over the network.
    const list = usageOf(await client.request('provider.usage.list.request', {}, 90_000))
    recordLimits(list)
    useUsage.setState({ limits: list, limitsError: undefined })
  } catch (error) {
    useUsage.setState({ limits: useUsage.getState().limits ?? [], limitsError: (error as Error).message })
  }
}

async function loadCredits(): Promise<void> {
  try {
    const payload = await client.request('provider.credits.list.request', {}, 60_000)
    const providers = Array.isArray(payload.providers) ? (payload.providers as Json[]) : []
    useUsage.setState({
      credits: providers.flatMap((p): ResetCredits[] => {
        if (typeof p.provider !== 'string') return []
        const options = Array.isArray(p.options) ? (p.options as Json[]) : []
        return [
          {
            provider: p.provider,
            available: typeof p.available === 'number' ? p.available : 0,
            error: typeof p.error === 'string' ? p.error : undefined,
            options: options.flatMap((o): ResetOption[] =>
              typeof o.label === 'string'
                ? [
                    {
                      creditId: typeof o.creditId === 'string' ? o.creditId : undefined,
                      kind: typeof o.kind === 'string' ? o.kind : '',
                      label: o.label,
                      description: typeof o.description === 'string' ? o.description : undefined,
                      count: typeof o.count === 'number' ? o.count : 0,
                      expiresAt: typeof o.expiresAt === 'string' ? o.expiresAt : undefined,
                    },
                  ]
                : [],
            ),
          },
        ]
      }),
    })
  } catch {
    // No plugin on the service to say: no resets shown.
    useUsage.setState({ credits: [] })
  }
}

async function readLogs(): Promise<void> {
  if (useUsage.getState().reading) return
  useUsage.setState({ reading: true })
  try {
    const report = reportFromJson(await window.aries.usage.local())
    useUsage.setState(report ? { report } : {})
  } catch {
  } finally {
    useUsage.setState({ reading: false })
  }
}

/** Asks the service for the plan limits and the resets, and reads this computer's session logs again. */
export function refreshUsage(): void {
  void loadLimits()
  void loadCredits()
  void readLogs()
}

onConnected(() => {
  const view = useApp.getState().view
  if (view.kind === 'page' && view.page === 'usage') refreshUsage()
})

/** The attempts' names by provider and credit: a retry after no answer is the same attempt, not a second credit. */
const attempts = new Map<string, string>()

function providerDisplayName(providerId: string): string {
  const fromLimits = useUsage.getState().limits?.find((u) => u.id === providerId)?.name
  if (fromLimits) return fromLimits
  const fromAgents = useApp.getState().providers.find((a) => a.id === providerId)?.label
  if (fromAgents) return fromAgents
  return providerId === 'codex' ? 'Codex' : providerId === 'claude' ? 'Claude' : providerId
}

async function spendReset(provider: string, creditId?: string): Promise<void> {
  const name = providerDisplayName(provider)
  const key = `${provider}\u0000${creditId ?? ''}`
  const requestId = attempts.get(key) ?? crypto.randomUUID().replace(/-/g, '')
  attempts.set(key, requestId)
  useUsage.setState({ using: provider })
  try {
    const payload = await client.request(
      'provider.credits.use.request',
      { input: { provider, requestId, ...(creditId ? { creditId } : {}) } },
      120_000,
    )
    for (const k of [...attempts.keys()]) if (k.startsWith(`${provider}\u0000`)) attempts.delete(k)
    const outcome = typeof payload.outcome === 'string' ? payload.outcome : ''
    notify(
      outcome === 'reset'
        ? tf('{} limits reset', name)
        : outcome === 'nothing_to_reset'
          ? tf('{} has nothing to reset right now; no credit was used', name)
          : outcome === 'already_redeemed'
            ? tf('That {} reset was already used', name)
            : outcome === 'no_credit'
              ? tf('{} has no reset credits left', name)
              : tf('{} answered: {}', name, outcome),
    )
    // The service may still report the reading from before for a moment: once more a little later.
    refreshUsage()
    setTimeout(refreshUsage, 3000)
  } catch (error) {
    const e = (error as Error).message
    if (!/could not confirm|did not answer|timed out/.test(e)) attempts.delete(key)
    notify(tf('Could not use the reset: {}', e), 'error')
  } finally {
    useUsage.setState({ using: null })
  }
}

// ---------------------------------------------------------------------------

function ProviderGlyph({ source, className }: { source: 'claude' | 'codex'; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        'inline-flex shrink-0 items-center justify-center text-muted-foreground [&>svg]:size-full',
        className,
      )}
      // The providers' own marks.
      dangerouslySetInnerHTML={{ __html: source === 'claude' ? claudeSvg : codexSvg }}
    />
  )
}

const hitRate = (k: Tokens) => {
  const r = cacheHitRate(k)
  return r === null ? '—' : `${Math.round(r * 100)}%`
}

function Tile({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-0.5 rounded-xl border bg-card px-4 py-3">
      <span className="truncate text-[11px] text-muted-foreground">{label}</span>
      <span className="truncate text-[18px] font-semibold">{value}</span>
      {note && <span className="line-clamp-2 text-[11px] text-muted-foreground/70">{note}</span>}
    </div>
  )
}

function TotalsRow({ totals }: { totals: Totals }) {
  const k = totals.tokens
  return (
    <div className="flex gap-4">
      <Tile
        label={t('Est. cost')}
        value={dollars(totals.cost)}
        note={totals.unpriced > 0 ? tf('{} tokens unpriced', compact(totals.unpriced)) : undefined}
      />
      <Tile label={t('Input')} value={compact(k.input)} />
      <Tile label={t('Output')} value={compact(k.output)} />
      <Tile label={t('Cache read')} value={compact(k.cacheRead)} />
      <Tile label={t('Cache write')} value={compact(k.cacheWrite)} />
      <Tile label={t('Cache hit rate')} value={hitRate(k)} note={tf('{} responses', totals.responses)} />
    </div>
  )
}

/** A bar per day: the estimated cost, or the tokens when nothing is priced. */
function DaysChart({ stats, lastDay }: { stats: Stats; lastDay: number }) {
  const byCost = stats.days.some((d) => d.cost > 0)
  const value = (d: Totals) => (byCost ? d.cost : tokensTotal(d.tokens))
  const max = Math.max(...stats.days.map(value), Number.MIN_VALUE)
  const n = stats.days.length
  return (
    <SectionCard className="flex flex-col gap-2 p-4">
      <SectionLabel>{byCost ? t('Estimated cost per day') : t('Tokens per day')}</SectionLabel>
      <div className={cn('flex h-[120px] items-end', n > 10 ? 'gap-[3px]' : 'gap-2')}>
        {stats.days.map((d, i) => {
          const v = value(d)
          return (
            <div
              key={i}
              className="flex h-full flex-1 flex-col justify-end"
              title={`${dayLabel(lastDay - n + 1 + i)} · ${byCost ? dollars(v) : compact(v)}`}
            >
              <div
                className={cn('w-full rounded-t-[4px]', i === n - 1 ? 'bg-primary' : 'bg-primary/55')}
                style={{ height: `${(v / max) * 100}%`, minHeight: v > 0 ? 2 : 0 }}
              />
            </div>
          )
        })}
      </div>
      <div className="flex text-[11px] text-muted-foreground/70">
        <span className="flex-1">{dayLabel(lastDay - n + 1)}</span>
        <span>{t('Today')}</span>
      </div>
    </SectionCard>
  )
}

const NUM = 'w-[76px] shrink-0 truncate text-right'

function ModelsTable({ stats }: { stats: Stats }) {
  if (!stats.models.length) return <p className="text-[14px] text-muted-foreground">{t('No sessions in this range')}</p>
  const head = (s: string) => <span className={cn(NUM, 'text-[11px] text-muted-foreground/70')}>{s}</span>
  const cell = (s: string, strong = false) => (
    <span className={cn(NUM, 'font-mono text-[12px]', strong ? 'text-foreground' : 'text-muted-foreground')}>{s}</span>
  )
  return (
    <SectionCard>
      <div className="flex items-center gap-2 border-b px-4 py-2">
        <span className="flex-1 text-[11px] text-muted-foreground/70">{t('Model')}</span>
        {head(t('Input'))}
        {head(t('Output'))}
        {head(t('Cache read'))}
        {head(t('Cache write'))}
        {head(t('Hit rate'))}
        {head(t('Est. cost'))}
      </div>
      {stats.models.map((m) => {
        const k = m.totals.tokens
        return (
          <div
            key={`${m.source}/${m.model}`}
            className="flex items-center gap-2 border-t px-4 py-2 first-of-type:border-t-0"
          >
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <ProviderGlyph source={m.source} className="size-3.5" />
              <span className="selectable truncate font-mono text-[12px]">{m.model}</span>
            </span>
            {cell(compact(k.input))}
            {cell(compact(k.output))}
            {cell(compact(k.cacheRead))}
            {cell(compact(k.cacheWrite))}
            {cell(hitRate(k))}
            {cell(m.priced ? dollars(m.totals.cost) : t('unpriced'), m.priced)}
          </div>
        )
      })}
    </SectionCard>
  )
}

/** The session-log half: the range switch, totals, the days and the models. */
function HistorySection() {
  const [range, setRange] = useState<Range>('week')
  const report = useUsage((s) => s.report)
  const reading = useUsage((s) => s.reading)
  const hosts = useHosts((s) => s.state)
  // Connected to another computer: the numbers are this one's.
  const remote = !!hosts && hosts.current !== null && !hosts.spaces.some((s) => s.id === hosts.current)
  const stats = report?.[range]
  return (
    <section className="flex flex-col gap-4">
      <div className="flex items-center gap-3">
        <div className="flex flex-1 items-center gap-2">
          <h2 className="text-[16px] font-medium">{t("This computer's sessions")}</h2>
          {reading && report && <Spinner className="size-4" />}
        </div>
        <Segmented<Range>
          value={range}
          onChange={setRange}
          options={[
            { id: 'today', label: t('Today') },
            { id: 'week', label: t('7 days') },
            { id: 'month', label: t('30 days') },
          ]}
        />
      </div>
      {remote && (
        <div className="flex items-center gap-2">
          <Info className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="flex-1 text-[12px] text-muted-foreground">
            {t(
              'Connected to another computer: these numbers cover the sessions on this one only. The limits below come from the connected host',
            )}
          </span>
        </div>
      )}
      {!report && reading && <div className="h-[240px] animate-pulse rounded-xl bg-muted/50" />}
      {!report && !reading && <p className="text-[14px] text-muted-foreground">{t('No session logs found')}</p>}
      {report && stats && (
        <div className="flex flex-col gap-4">
          <TotalsRow totals={stats.totals} />
          {range !== 'today' && <DaysChart stats={stats} lastDay={report.lastDay} />}
          <ModelsTable stats={stats} />
          <p className="text-[11px] text-muted-foreground/70">
            {t(
              'Cost is an estimate at API list prices, not your subscription bill. Models without a known price are left out of it',
            )}
          </p>
        </div>
      )}
    </section>
  )
}

/** The window's readings over its span: from its start (when its length is known) or the first reading, to its reset. */
function Trend({
  points,
  resets,
  length,
  tone,
}: {
  points: Point[]
  resets: number | null
  length: number | null
  tone: string
}) {
  const first = points[0]?.at ?? 0
  const last = points[points.length - 1]?.at ?? 0
  const start = resets !== null && length !== null ? Math.min(resets - length, first) : first
  const end = Math.max(resets ?? last, last + 1)
  const x = (at: number) => ((at - start) / (end - start)) * 100
  const y = (pct: number) => 44 - (pct / 100) * 44
  return (
    <div className="h-[44px] border-b" aria-label={t('Use over this window')} role="img">
      <svg viewBox="0 0 100 44" preserveAspectRatio="none" className={cn('size-full overflow-visible', tone)}>
        <polyline
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          vectorEffect="non-scaling-stroke"
          points={points.map((p) => `${x(p.at)},${y(p.pct)}`).join(' ')}
        />
      </svg>
    </div>
  )
}

const leftTone = (left: number) => (left < 10 ? 'text-destructive' : left < 25 ? 'text-warning' : 'text-success')
const leftBar = (left: number) => (left < 10 ? 'bg-destructive' : left < 25 ? 'bg-warning' : 'bg-success')

const ROW_BADGE_TONES = [
  'bg-[#7c6ac7]/15 text-[#6654b3] dark:bg-[#9b8be0]/20 dark:text-[#c7bdf2]',
  'bg-[#3d7ef2]/15 text-[#2d66cc] dark:bg-[#5c98ff]/20 dark:text-[#a6c8ff]',
  'bg-[#2f9e7e]/15 text-[#227a61] dark:bg-[#49c09e]/20 dark:text-[#98e6ce]',
  'bg-[#c97a3d]/15 text-[#a15d29] dark:bg-[#e3985d]/20 dark:text-[#f5c79e]',
  'bg-[#6d8299]/15 text-[#52657a] dark:bg-[#8fa6bf]/20 dark:text-[#c3d3e5]',
  'bg-[#9d6bc4]/15 text-[#7f4fa6] dark:bg-[#b889de]/20 dark:text-[#dfc3f5]',
] as const

function shortTimeLeft(secs: number): string {
  const d = Math.floor(secs / 86_400)
  const h = Math.floor((secs % 86_400) / 3600)
  const m = Math.floor((secs % 3600) / 60)
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  return `${Math.max(1, m)}m`
}

function columnTitle(col: UsageColumn): string {
  const { group, cadence } = compactWindowParts(col)
  return group ? `${group} ${cadence}` : cadence
}

function WindowCell({
  usage,
  window: w,
  points,
  family,
}: {
  usage: ProviderUsage
  window: UsageWindow | undefined
  points: Point[]
  family: string
}) {
  if (!w || w.used === undefined) {
    return <span className="text-[12px] text-muted-foreground/40">—</span>
  }
  const nowMs = Date.now()
  const now = Math.floor(nowMs / 1000)
  const eff = windowEffectiveUsed(w, nowMs)
  if (!eff) return <span className="text-[12px] text-muted-foreground/40">—</span>
  const used = eff.used
  const left = Math.round(Math.max(0, Math.min(100, 100 - used)))
  const resetsSec = w.resetsAt ? rfc3339(w.resetsAt) : null
  const resetsIn = eff.resets && eff.resets > nowMs ? shortTimeLeft(Math.round((eff.resets - nowMs) / 1000)) : ''
  const untouched = !resetsIn && left >= 100 && family === 'antigravity'
  const length = windowLength(w.id, w.label)
  const current = currentWindow(points, resetsSec)
  const runsOut = forecast(current, now, used, resetsSec, length)
  const tone = leftTone(left)
  const bar = leftBar(left)

  return (
    <HoverCard.Root openDelay={160} closeDelay={100}>
      <HoverCard.Trigger asChild>
        <div
          tabIndex={0}
          className="flex min-w-[116px] cursor-default items-center gap-1.5 rounded-md py-0.5 outline-hidden focus-visible:ring-1 focus-visible:ring-ring"
          role="meter"
          aria-label={`${usage.name} ${w.label}`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={left}
        >
          <span className="h-[6px] min-w-[34px] flex-1 overflow-hidden rounded-full bg-muted">
            {left > 0 && (
              <span
                className={cn('block h-full rounded-full', bar)}
                style={{ width: `${left}%`, minWidth: left < 4 ? 4 : undefined }}
              />
            )}
          </span>
          <span className={cn('w-8 shrink-0 text-right font-mono text-[12px] font-semibold tabular-nums', tone)}>
            {left}%
          </span>
          <span className="min-w-[44px] shrink-0 text-right font-mono text-[11px] whitespace-nowrap text-muted-foreground/75 tabular-nums">
            {resetsIn || (untouched ? t('Unused') : '')}
          </span>
        </div>
      </HoverCard.Trigger>
      <HoverCard.Portal>
        <HoverCard.Content
          side="top"
          align="center"
          sideOffset={6}
          className="z-50 flex w-[264px] flex-col gap-2 rounded-xl border bg-popover p-3 text-popover-foreground shadow-md outline-hidden data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-[12.5px] font-semibold">{usage.name}</span>
            <span className={cn('font-mono text-[12px] font-semibold tabular-nums', tone)}>{tf('{}% left', left)}</span>
          </div>
          <div className="text-[11.5px] text-muted-foreground">
            {w.label} · {tf('{}% used', Math.round(used))}
          </div>
          {current.length >= 2 && <Trend points={current} resets={resetsSec} length={length} tone={tone} />}
          <div className="flex flex-col gap-0.5 text-[11px] text-muted-foreground">
            {resetsSec !== null && eff.resets && eff.resets > nowMs ? (
              <span>{tf('Resets {}', timeLabel(resetsSec))}</span>
            ) : untouched ? (
              <span>{t('Window not started')}</span>
            ) : null}
            {runsOut !== null && (
              <span className="font-medium text-warning">
                {tf('At this pace, used up around {}', timeLabel(runsOut))}
              </span>
            )}
          </div>
        </HoverCard.Content>
      </HoverCard.Portal>
    </HoverCard.Root>
  )
}

/** Claude Code's `/limit-reset`: a Terminal window on this Mac; elsewhere, said. */
function openLimitReset(remote: boolean): void {
  if (remote || window.aries.platform !== 'darwin') {
    notify(tf('Run “claude /{}” in a terminal on the computer', 'limit-reset'))
    return
  }
  const { view, workspaces } = useApp.getState()
  const dir = view.kind === 'workspace' ? workspaces[view.workspaceId]?.directory : undefined
  void window.aries.runInTerminal(
    dir ? `cd '${dir.replace(/'/g, "'\\''")}' && claude /limit-reset` : 'cd ~ && claude /limit-reset',
  )
}

function ResetLine({
  icon,
  title,
  note,
  action,
}: {
  icon?: ReactNode
  title: string
  note?: string
  action: ReactNode
}) {
  return (
    <div className="flex items-center gap-2">
      {icon ?? <Ticket className="size-3.5 text-muted-foreground" />}
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-[12px]">{title}</span>
        {note && <span className="text-[11px] text-muted-foreground/70">{note}</span>}
      </div>
      {action}
    </div>
  )
}

/** Updates a CLI too old to say its limits, the way it was installed, then reads the limits again. */
function UpdateCli({ program, provider }: { program: string; provider: string }) {
  const update = usePages((s) => s.agentUpdates[program])
  useEffect(() => {
    void loadAgentUpdate(program)
  }, [program])
  if (!update?.install) return null
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        size="sm"
        variant="outline"
        disabled={update.updating}
        onClick={() =>
          void updateAgent(program, [provider]).then(() => {
            if (!usePages.getState().agentUpdates[program]?.error) void loadLimits()
          })
        }
      >
        {update.updating ? <Spinner className="size-4" /> : <Download />}
        {update.updating ? t('Updating…') : update.latest ? tf('Update to {}', update.latest) : t('Update CLI')}
      </Button>
      {update.error && (
        <span className="text-[12px] text-destructive">{tf('Could not update it: {}', update.error)}</span>
      )}
    </div>
  )
}

function FamilyMatrix({
  group,
  remote,
  onUse,
}: {
  group: UsageFamilyGroup
  remote: boolean
  onUse: (provider: string, option: ResetOption) => void
}) {
  const history = useUsage((s) => s.history)
  const allCredits = useUsage((s) => s.credits)
  const usingProvider = useUsage((s) => s.using)
  const [sortCol, setSortCol] = useState<string | null>(null)
  const [onlyAvailable, setOnlyAvailable] = useState(false)

  const multi = group.accounts.length > 1
  const availableCount = group.healthyCount + group.lowCount
  const canFilter = multi && group.exhaustedCount > 0 && availableCount > 0
  const nowMs = Date.now()
  const creditsByProvider = new Map(
    (allCredits ?? [])
      .filter((c) => group.accounts.some((a) => a.id === c.provider) && (c.available > 0 || !!c.error))
      .map((c) => [c.provider, c]),
  )
  const hasCreditsCol = creditsByProvider.size > 0
  const hasPlanCol = group.columns.length <= 3 && group.accounts.some((a) => !!a.plan)
  const hasBuiltinClaude = group.accounts.some((a) => a.id === 'claude')

  const activeSortCol = sortCol && group.columns.some((c) => c.id === sortCol) ? sortCol : null
  let rows = group.accounts.map((usage, originalIndex) => ({ usage, originalIndex }))
  if (onlyAvailable && canFilter) {
    rows = rows.filter(({ usage }) => {
      const lefts = usage.windows
        .map((w) => windowRemainingPct(w, nowMs)?.left)
        .filter((v): v is number => v !== undefined)
      return lefts.length > 0 && Math.min(...lefts) > 0
    })
  }
  if (activeSortCol) {
    rows = [...rows].sort((a, b) => {
      const wa = a.usage.windows.find((w) => w.id === activeSortCol)
      const wb = b.usage.windows.find((w) => w.id === activeSortCol)
      const la = wa ? (windowRemainingPct(wa, nowMs)?.left ?? -1) : -1
      const lb = wb ? (windowRemainingPct(wb, nowMs)?.left ?? -1) : -1
      return lb - la || a.originalIndex - b.originalIndex
    })
  }

  const toggleSort = (colId: string) => {
    if (!multi) return
    setSortCol((prev) => (prev === colId ? null : colId))
  }

  const windowColSpan = Math.max(1, group.columns.length)

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-2">
          <ProviderMark family={group.family} size={17} />
          <h3 className="text-[14.5px] font-semibold">{group.name}</h3>
        </div>
        {multi && (
          <span className="rounded-full border bg-secondary px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
            {tf('{} accounts', group.accounts.length)}
          </span>
        )}
        {multi && availableCount > 0 && (
          <span className="rounded-full bg-success/12 px-2 py-0.5 text-[11px] font-medium text-success">
            {tf('{} available', availableCount)}
          </span>
        )}
        {multi && group.exhaustedCount > 0 && (
          <span className="rounded-full bg-destructive/10 px-2 py-0.5 text-[11px] font-medium text-destructive">
            {tf('{} exhausted', group.exhaustedCount)}
          </span>
        )}
        <div className="flex-1" />
        {activeSortCol && (
          <Button size="sm" variant="ghost" className="h-7 px-2 text-[11.5px]" onClick={() => setSortCol(null)}>
            {t('Reset order')}
          </Button>
        )}
        {canFilter && (
          <Button
            size="sm"
            variant={onlyAvailable ? 'secondary' : 'outline'}
            aria-pressed={onlyAvailable}
            className="h-7 px-2.5 text-[11.5px]"
            onClick={() => setOnlyAvailable((v) => !v)}
          >
            {t('Available only')}
          </Button>
        )}
      </div>

      <SectionCard>
        {multi && group.accounts.length >= 3 && (
          <div className="flex items-center justify-between gap-2 border-b bg-secondary/35 px-4 py-2 text-[11.5px] text-muted-foreground">
            <span>
              {tf('{} of {} accounts', rows.length, group.accounts.length)} ·{' '}
              {t('Click a column header to sort by remaining quota')}
            </span>
          </div>
        )}
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-[12px]">
            <thead>
              <tr className="border-b text-left text-[11.5px] font-medium text-muted-foreground">
                <th className="py-2.5 pr-3 pl-4 font-medium whitespace-nowrap">{t('Account')}</th>
                {hasPlanCol && <th className="px-3 py-2.5 font-medium whitespace-nowrap">{t('Plan')}</th>}
                {group.columns.map((col) => {
                  const sorted = activeSortCol === col.id
                  return (
                    <th
                      key={col.id}
                      aria-sort={multi ? (sorted ? 'descending' : 'none') : undefined}
                      className="px-3 py-2.5 font-medium whitespace-nowrap"
                    >
                      <button
                        type="button"
                        disabled={!multi}
                        onClick={() => toggleSort(col.id)}
                        className={cn(
                          'inline-flex items-center gap-1.5 text-left',
                          multi && 'cursor-pointer hover:text-foreground',
                          sorted && 'text-foreground',
                        )}
                      >
                        <span>{columnTitle(col)}</span>
                        {multi && col.avgLeft !== null && (
                          <span className="font-mono text-[10.5px] font-normal text-muted-foreground/75">
                            {tf('avg {}%', col.avgLeft)}
                          </span>
                        )}
                        {sorted && <ArrowDown className="size-3" />}
                      </button>
                    </th>
                  )
                })}
                {!group.columns.length && <th className="px-3 py-2.5 font-medium">{t('Status')}</th>}
                {hasCreditsCol && (
                  <th className="py-2.5 pr-4 pl-3 font-medium whitespace-nowrap">{t('Limit resets')}</th>
                )}
              </tr>
            </thead>
            <tbody>
              {rows.map(({ usage, originalIndex }) => {
                const credits = creditsByProvider.get(usage.id)
                const busy = usingProvider === usage.id
                const onlyError = usage.windows.length === 0 && (!!usage.error || !!usage.updateProgram)
                return (
                  <tr
                    key={usage.id}
                    className="border-t border-border/60 transition-colors first:border-t-0 hover:bg-secondary/35"
                  >
                    <td className="py-2.5 pr-3 pl-4 align-middle whitespace-nowrap">
                      <div className="flex items-center gap-2">
                        {multi && (
                          <span
                            className={cn(
                              'inline-flex size-[18px] shrink-0 items-center justify-center rounded-[5px] font-mono text-[10.5px] font-semibold',
                              ROW_BADGE_TONES[originalIndex % ROW_BADGE_TONES.length],
                            )}
                          >
                            {originalIndex + 1}
                          </span>
                        )}
                        <span className="font-medium text-foreground">{usage.name}</span>
                        {!hasPlanCol && usage.plan && (
                          <span className="text-[11px] text-muted-foreground">{usage.plan}</span>
                        )}
                        {!onlyError && usage.error && (
                          <span title={usage.error} className="inline-flex text-warning">
                            <AlertCircle className="size-3.5" />
                          </span>
                        )}
                      </div>
                    </td>

                    {hasPlanCol && (
                      <td className="px-3 py-2.5 align-middle whitespace-nowrap text-muted-foreground">
                        {usage.plan ?? '—'}
                      </td>
                    )}
                    {onlyError ? (
                      <td colSpan={windowColSpan} className="px-3 py-2.5 align-middle">
                        <div className="flex flex-wrap items-center gap-3">
                          {usage.error && <span className="text-[12px] text-muted-foreground">{usage.error}</span>}
                          {usage.updateProgram && !remote && (
                            <UpdateCli program={usage.updateProgram} provider={usage.id} />
                          )}
                        </div>
                      </td>
                    ) : (
                      <>
                        {group.columns.map((col) => {
                          const w = usage.windows.find((x) => x.id === col.id)
                          return (
                            <td key={col.id} className="px-3 py-2.5 align-middle">
                              <WindowCell
                                usage={usage}
                                window={w}
                                points={w ? (history[limitKey(usage, w)] ?? []) : []}
                                family={group.family}
                              />
                            </td>
                          )
                        })}
                        {!group.columns.length && <td className="px-3 py-2.5 align-middle text-muted-foreground">—</td>}
                      </>
                    )}
                    {hasCreditsCol && (
                      <td className="py-2.5 pr-4 pl-3 align-middle whitespace-nowrap">
                        {credits ? (
                          <div className="flex flex-col gap-1.5">
                            {credits.error && (
                              <span className="text-[11px] text-muted-foreground/70">
                                {tf('Resets: {}', credits.error)}
                              </span>
                            )}
                            {credits.options
                              .filter((o) => o.count > 0)
                              .map((o) => {
                                const expires = o.expiresAt ? rfc3339(o.expiresAt) : null
                                return (
                                  <div
                                    key={`${o.creditId ?? ''}${o.kind}${o.label}`}
                                    className="flex items-center gap-2"
                                    title={expires !== null ? tf('expires {}', timeLabel(expires)) : undefined}
                                  >
                                    <span className="inline-flex items-center gap-1 text-[11.5px] text-muted-foreground">
                                      <Ticket className="size-3" />
                                      {o.label} × {o.count}
                                    </span>
                                    {busy ? (
                                      <Spinner className="size-3.5" />
                                    ) : (
                                      <Button
                                        size="sm"
                                        variant="outline"
                                        className="h-6 px-2 text-[11px]"
                                        onClick={() => onUse(usage.id, o)}
                                      >
                                        {t('Use')}
                                      </Button>
                                    )}
                                  </div>
                                )
                              })}
                          </div>
                        ) : (
                          <span className="text-muted-foreground/40">—</span>
                        )}
                      </td>
                    )}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        {hasBuiltinClaude && (
          <div className="border-t border-border/60 px-4 py-2.5">
            <ResetLine
              title={t('Limit resets')}
              note={t('Claude Code shows how many are left and asks before using one')}
              action={
                <Button size="sm" variant="outline" onClick={() => openLimitReset(remote)}>
                  {t('Open')}
                </Button>
              }
            />
          </div>
        )}
      </SectionCard>
    </div>
  )
}

/** Spending a reset credit cannot be undone: said, and asked first. */
function UseResetDialog({ provider, option, onClose }: { provider: string; option: ResetOption; onClose: () => void }) {
  const name = providerDisplayName(provider)
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex flex-col gap-4 sm:max-w-none" style={{ width: 'min(468px, calc(100vw - 48px))' }}>
        <DialogHeader>
          <DialogTitle>{t('Use a reset credit?')}</DialogTitle>
          <DialogDescription className="text-[14px] leading-5 whitespace-pre-line text-muted-foreground">
            {(option.description ? `${option.description}\n\n` : '') +
              tf(
                'This uses 1 of your {} {} reset credits ({}). It cannot be undone.',
                option.count,
                name,
                option.label,
              )}
          </DialogDescription>
        </DialogHeader>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            {t('Cancel')}
          </Button>
          <Button
            onClick={() => {
              onClose()
              void spendReset(provider, option.creditId)
            }}
          >
            {t('Use credit')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

/** The plan limits, grouped by provider family in a unified account matrix. */
function LimitsSection() {
  useZh()
  const limits = useUsage((s) => s.limits)
  const error = useUsage((s) => s.limitsError)
  const agents = useApp((s) => s.providers)
  const hosts = useHosts((s) => s.state)
  const remote = !!hosts && hosts.current !== null && !hosts.spaces.some((s) => s.id === hosts.current)
  const [using, setUsing] = useState<{ provider: string; option: ResetOption } | null>(null)
  // Exclude explicitly disabled agents while preserving plugin-contributed quota entries.
  const list =
    limits && agents.length
      ? limits.filter((u) => {
          const known = agents.find((a) => a.id === u.id)
          return !known || known.enabled
        })
      : limits
  const groups = list ? groupUsageByFamily(list, agents) : null
  return (
    <section className="flex flex-col gap-5">
      <h2 className="text-[16px] font-medium">{t('Plan limits')}</h2>
      {!groups && <div className="h-[140px] animate-pulse rounded-xl bg-muted/50" />}
      {groups && groups.length === 0 && (
        <p className="text-[14px] text-muted-foreground">{error ?? t('No usage reported by your providers')}</p>
      )}
      {groups && groups.length > 0 && (
        <div className="flex flex-col gap-6">
          {groups.map((group) => (
            <FamilyMatrix
              key={group.family}
              group={group}
              remote={remote}
              onUse={(provider, option) => setUsing({ provider, option })}
            />
          ))}
        </div>
      )}
      {using && <UseResetDialog provider={using.provider} option={using.option} onClose={() => setUsing(null)} />}
    </section>
  )
}

function UsagePage() {
  useZh()
  useEffect(() => {
    refreshUsage()
  }, [])
  return (
    <TitledPage
      title={t('Usage')}
      actions={
        <Button
          variant="ghost"
          size="icon"
          title={t('Refresh')}
          aria-label={t('Refresh')}
          className="-mr-2 text-muted-foreground"
          onClick={refreshUsage}
        >
          <RotateCw />
        </Button>
      }
    >
      <HistorySection />
      <LimitsSection />
    </TitledPage>
  )
}

registerPage({ id: 'usage', label: 'Usage', icon: <Activity />, component: UsagePage })
registerCommands([
  {
    id: 'page.usage',
    label: 'Usage',
    group: 'Go to',
    keywords: ['limits', 'quota', 'plan', 'cost'],
    run: () => showPage('usage'),
  },
])
