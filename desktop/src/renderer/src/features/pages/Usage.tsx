// Usage: what the agents used on this computer, from their own session logs
// (tokens, cache, an API-price estimate, by model and by day; read by the
// main process, `src/main/usageScan.ts`), and the plan limits the service
// reports, each with its trend over the window, when it resets, and when it
// runs out at the pace so far; a provider's banked limit resets, each used
// after asking.

import { Activity, Download, Info, RotateCw, Ticket } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { create } from 'zustand'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { t, tf } from '@/i18n'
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
import { useHosts } from '../hosts/store'
import { type ProviderUsage, type UsageWindow, usageOf } from './records'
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

async function spendReset(provider: string, creditId?: string): Promise<void> {
  const name = provider === 'codex' ? 'Codex' : 'Claude'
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

function WindowRow({ w, points }: { w: UsageWindow; points: Point[] }) {
  const now = nowSecs()
  const used = Math.max(0, Math.min(100, w.used ?? 0))
  const [bar, text] =
    used >= 90
      ? ['bg-destructive', 'text-destructive']
      : used >= 70
        ? ['bg-warning', 'text-warning']
        : ['bg-primary', 'text-primary']
  const resets = w.resetsAt ? rfc3339(w.resetsAt) : null
  const length = windowLength(w.id, w.label)
  const current = currentWindow(points, resets)
  const runsOut = w.used !== undefined ? forecast(current, now, w.used, resets, length) : null
  return (
    <div className="flex flex-col gap-[5px]">
      <div className="flex">
        <span className="flex-1 text-[12px]">{w.label}</span>
        <span className="font-mono text-[12px] text-muted-foreground">{`${Math.round(used)}%`}</span>
      </div>
      <div
        className="h-1.5 rounded-full bg-muted"
        role="meter"
        aria-label={w.label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={used}
      >
        <div className={cn('h-full rounded-full', bar)} style={{ width: `${used}%` }} />
      </div>
      {current.length >= 2 && <Trend points={current} resets={resets} length={length} tone={text} />}
      <div className="flex gap-2">
        {resets !== null && (
          <span className="flex-1 text-[11px] text-muted-foreground/70">{tf('Resets {}', timeLabel(resets))}</span>
        )}
        {runsOut !== null && (
          <span className="text-[11px] font-medium text-warning">
            {tf('At this pace, used up around {}', timeLabel(runsOut))}
          </span>
        )}
      </div>
    </div>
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

function ProviderCard({
  usage,
  remote,
  onUse,
}: {
  usage: ProviderUsage
  remote: boolean
  onUse: (provider: string, option: ResetOption) => void
}) {
  const history = useUsage((s) => s.history)
  const credits = useUsage((s) => s.credits?.find((c) => c.provider === usage.id))
  const busy = useUsage((s) => s.using === usage.id)
  const showResets = !!credits && (credits.available > 0 || !!credits.error)
  return (
    <SectionCard className="flex min-w-[300px] flex-1 flex-col gap-4 p-4">
      <div className="flex items-center gap-2">
        <span className="text-[14px] font-medium">{usage.name}</span>
        <span className="text-[12px] text-muted-foreground">{usage.plan ?? ''}</span>
      </div>
      {usage.error && <span className="text-[12px] text-muted-foreground">{usage.error}</span>}
      {usage.updateProgram && !remote && <UpdateCli program={usage.updateProgram} provider={usage.id} />}
      {usage.windows.map((w) => (
        <WindowRow key={w.id} w={w} points={history[limitKey(usage, w)] ?? []} />
      ))}
      {showResets && (
        <div className="flex flex-col gap-2 border-t border-border/60 pt-2">
          {credits.error && (
            <span className="text-[11px] text-muted-foreground/70">{tf('Resets: {}', credits.error)}</span>
          )}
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
                      <Spinner className="size-4" />
                    ) : (
                      <Button size="sm" variant="outline" onClick={() => onUse(usage.id, o)}>
                        {t('Use')}
                      </Button>
                    )
                  }
                />
              )
            })}
        </div>
      )}
      {/* Claude Code's own account: its banked resets are Claude Code's to show and use. */}
      {usage.id === 'claude' && (
        <div className="border-t border-border/60 pt-2">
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
  )
}

/** Spending a reset credit cannot be undone: said, and asked first. */
function UseResetDialog({ provider, option, onClose }: { provider: string; option: ResetOption; onClose: () => void }) {
  const name = provider === 'codex' ? 'Codex' : 'Claude'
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

/** The plan limits, as the service reports them, each with its trend. */
function LimitsSection() {
  const limits = useUsage((s) => s.limits)
  const error = useUsage((s) => s.limitsError)
  const agents = useApp((s) => s.providers)
  const hosts = useHosts((s) => s.state)
  const remote = !!hosts && hosts.current !== null && !hosts.spaces.some((s) => s.id === hosts.current)
  const [using, setUsing] = useState<{ provider: string; option: ResetOption } | null>(null)
  // Only the agents this host has and has on: the service also reports providers nobody uses here.
  const list = limits && agents.length ? limits.filter((u) => agents.some((a) => a.id === u.id && a.enabled)) : limits
  return (
    <section className="flex flex-col gap-4">
      <h2 className="text-[16px] font-medium">{t('Plan limits')}</h2>
      {!list && <div className="h-[140px] animate-pulse rounded-xl bg-muted/50" />}
      {list && list.length === 0 && (
        <p className="text-[14px] text-muted-foreground">{error ?? t('No usage reported by your providers')}</p>
      )}
      {list && list.length > 0 && (
        <div className="flex flex-wrap gap-4">
          {list.map((u) => (
            <ProviderCard
              key={u.id}
              usage={u}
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
