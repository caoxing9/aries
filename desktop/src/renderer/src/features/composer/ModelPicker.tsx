// The composer's model picker, after T3 Code's: a rail of the starred models and of each agent, a search over
// all of them, the models of the one picked (starred, numbered ⌘1…⌘9, the
// earlier ones under "Show more"), the model's reasoning levels beside
// them, and a footer with its speed and other switches. The access mode
// is its own chip beside it.
//
// The rail is the harness: in an open conversation a model of its own
// agent switches in place, one of another agent continues the
// conversation there (a fork); a draft takes any.

import {
  Bot,
  Check,
  ListTodo,
  Lock,
  PenLine,
  Search,
  Shield,
  ShieldOff,
  Star,
  TriangleAlert,
  Workflow,
  Zap,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { t, tf, useZh } from '@/i18n'
import { type Provider, providerAvailable } from '@aries/core/model'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useSettings } from '@/store/settings'
import { loadDiagnostic, usePages } from '../pages/store'
import { onThisMac } from './attach'
import {
  type ControlTarget,
  defaultThinking,
  forbiddenModel,
  fullAccess,
  isSpeed,
  speedFor,
  speedOptions,
  loadLocalModels,
  localModels,
  modelLabel,
  thinkingOptions,
  toggleFavoriteModel,
  useLocal,
} from './controls'
import { Mark } from './marks'

/** Asks the picker on screen to open (`/model`). */
export const OPEN_MODEL_PICKER = 'aries:open-model-picker'
/** Asks the access mode's menu on screen to open (`/permissions`). */
export const OPEN_MODE_MENU = 'aries:open-mode-menu'

interface Row {
  provider: string
  agent: string
  model: string
  name: string
  /** Through a gateway (Magpie): a `provider/model` id. */
  gateway: boolean
  /** A subscription signed in to another client. */
  subscription: boolean
}

const keyOf = (r: Row) => `${r.provider}:${r.model}`
const ALIASES = ['opus', 'sonnet', 'haiku', 'fable', 'default']
const SUBS = ['claude', 'codex', 'copilot', 'devin', 'grok', 'cursor', 'gemini', 'antigravity', 'qoder']

/** The models `p` runs itself: the agent's own list first, then the service's extras. */
function rowsOf(p: Provider, local: ReturnType<typeof useLocal.getState>['models']): Row[] {
  const row = (id: string, name: string, description = ''): Row => {
    const prefix = id.includes('/') ? id.slice(0, id.indexOf('/')) : null
    return {
      provider: p.id,
      agent: p.label,
      model: id,
      name,
      gateway: !!prefix || description.includes('via magpie'),
      subscription: !!prefix && SUBS.includes(prefix),
    }
  }
  const own = localModels(p.id, local)
  let rows: Row[]
  if (own) {
    rows = own.map((m) => row(m.id, m.name))
    for (const m of p.models)
      if (!ALIASES.includes(m.id) && !rows.some((r) => r.model === m.id)) rows.push(row(m.id, m.label))
  } else rows = p.models.map((m) => row(m.id, m.label, m.description))
  return rows.filter((r) => (p.id !== 'claude' || !r.model.includes('/')) && !forbiddenModel(r.model, r.name))
}

/** A Claude model's family and version, from its label: `Opus 4.8 1M` is (`opus`, [4, 8]). */
function familyVersion(label: string): [string, number[]] | null {
  const [first, second] = label.split(/\s+/)
  const f = first?.toLowerCase()
  if (!f || !['opus', 'sonnet', 'haiku', 'fable'].includes(f) || !second) return null
  const v = second.split('.').map(Number)
  return v.some(Number.isNaN) ? null : [f, v]
}

const older = (a: number[], b: number[]) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++)
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0)
  return false
}

/** Each family's models older than its newest (Claude Code's own list has the newest). */
function olderRows(rows: Row[], selected: string): Set<string> {
  const newest = new Map<string, number[]>()
  for (const r of rows) {
    const fv = familyVersion(r.name)
    if (fv && (!newest.has(fv[0]) || older(newest.get(fv[0]) ?? [], fv[1]))) newest.set(fv[0], fv[1])
  }
  return new Set(
    rows
      .filter((r) => r.model !== selected)
      .filter((r) => {
        const fv = familyVersion(r.name)
        return !!fv && older(fv[1], newest.get(fv[0]) ?? [])
      })
      .map(keyOf),
  )
}

/** The picker's chip: the agent's mark, the model, its reasoning (and ⚡ when fast). */
export function ModelPicker({ target }: { target: ControlTarget }) {
  const c = target.controls
  const [open, setOpen] = useState(false)
  const providers = useApp((s) => s.providers)
  const local = useLocal((s) => s.models)
  useZh()
  const provider = providers.find((p) => p.id === c.provider)
  const name = modelLabel(c, provider, local)
  const levels = thinkingOptions(provider, c.model, local)
  const thinking = levels.find((o) => o.id === c.thinking)?.label
  const speeds = speedOptions(provider, c.model, local)
  const fast = c.features.some(
    (f) => isSpeed(f.id) && (f.value === true || (f.type === 'select' && speedFor(f.value, speeds) !== 'default')),
  )

  useEffect(() => {
    const onOpen = () => setOpen(true)
    window.addEventListener(OPEN_MODEL_PICKER, onOpen)
    return () => window.removeEventListener(OPEN_MODEL_PICKER, onOpen)
  }, [])

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        // A provider switcher may have rewritten the agents' configs since.
        if (next) loadLocalModels()
        setOpen(next)
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={t('Model')}
          className={cn(
            'group/model flex h-7 min-w-0 shrink items-center gap-1.5 rounded-full px-2 text-[13px] text-muted-foreground outline-none hover:bg-accent/70 hover:text-foreground',
            'focus-visible:ring-2 focus-visible:ring-ring/40 data-[state=open]:bg-accent/70 data-[state=open]:text-foreground',
          )}
        >
          <Mark provider={c.provider} size={18} />
          {/* Under a narrow composer, the agent's mark alone. */}
          <span className="max-w-56 truncate @max-[420px]/controls:hidden">{name}</span>
          {(thinking || fast) && (
            <span className="flex shrink-0 items-center gap-1 @max-[420px]/controls:hidden">
              {thinking && <span>{t(thinking)}</span>}
              {fast && <Zap className="size-3" />}
            </span>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="end"
        sideOffset={4}
        className="w-[552px] max-w-[calc(100vw-24px)] overflow-hidden rounded-lg border-foreground/10 p-0"
        onOpenAutoFocus={(e) => e.preventDefault()}
        data-testid="model-picker"
      >
        <Panel target={target} close={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  )
}

type Tab = { kind: 'favorites' } | { kind: 'agent'; id: string }

function Panel({ target, close }: { target: ControlTarget; close: () => void }) {
  const c = target.controls
  const favorites = useSettings((s) => s.favoriteModels ?? [])
  const all = useApp((s) => s.providers).filter((p) => p.enabled)
  const [tab, setTab] = useState<Tab>(() =>
    favorites.length ? { kind: 'favorites' } : { kind: 'agent', id: c.provider },
  )
  const [query, setQuery] = useState('')
  const searching = !!query.trim()
  const search = useRef<HTMLInputElement>(null)
  // The search has the keys as the panel opens.
  useEffect(() => {
    const timer = setTimeout(() => search.current?.focus(), 30)
    return () => clearTimeout(timer)
  }, [])
  return (
    <div>
      <div className="flex h-[346px]">
        <div className="flex w-[360px] overflow-hidden">
          {!searching && <Rail providers={all} tab={tab} setTab={setTab} />}
          <div className="flex min-w-0 flex-1 flex-col border-l border-border/70 bg-foreground/[0.025]">
            <div className="px-4 pt-2.5">
              <label className="flex items-center gap-1 border-b border-border/70 pb-1.5 focus-within:border-primary">
                <Search className="size-4 text-muted-foreground/55" />
                <input
                  ref={search}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t('Search models…')}
                  className="h-[26px] min-w-0 flex-1 bg-transparent text-[14px] caret-primary outline-none placeholder:text-muted-foreground/70"
                />
              </label>
            </div>
            <List target={target} close={close} providers={all} tab={tab} query={query} />
          </div>
        </div>
        <Reasoning target={target} />
      </div>
      <Footer target={target} />
    </div>
  )
}

function Rail({ providers, tab, setTab }: { providers: Provider[]; tab: Tab; setTab: (t: Tab) => void }) {
  const button = (target: Tab, body: React.ReactNode, label: string, faded: boolean) => {
    const on =
      target.kind === tab.kind && (target.kind === 'favorites' || (tab.kind === 'agent' && target.id === tab.id))
    return (
      <Tooltip key={label + (target.kind === 'agent' ? target.id : '')}>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-label={label}
            onClick={() => setTab(target)}
            className={cn(
              'relative flex size-9 items-center justify-center rounded-md hover:bg-foreground/10',
              faded && 'opacity-50',
            )}
          >
            <span className="relative flex size-6 items-center justify-center">{body}</span>
            <span className={cn('absolute top-2 right-0 h-5 w-[3px] rounded-full bg-primary', !on && 'opacity-0')} />
          </button>
        </TooltipTrigger>
        <TooltipContent side="left">{label}</TooltipContent>
      </Tooltip>
    )
  }
  return (
    <div className="scroll-thin w-11 shrink-0 overflow-y-auto bg-foreground/[0.015]">
      <div className="flex flex-col gap-1 p-1">
        {button(
          { kind: 'favorites' },
          <Star className="size-5 fill-foreground text-foreground" />,
          t('Favorites'),
          false,
        )}
        <div className="h-px bg-border/70" />
        {providers.map((p) =>
          button(
            { kind: 'agent', id: p.id },
            <Mark provider={p.id} size={22} className="mr-0" />,
            p.label,
            !providerAvailable(p),
          ),
        )}
      </div>
    </div>
  )
}

function List({
  target,
  close,
  providers,
  tab,
  query,
}: {
  target: ControlTarget
  close: () => void
  providers: Provider[]
  tab: Tab
  query: string
}) {
  const c = target.controls
  const favs = useSettings((s) => s.favoriteModels ?? [])
  const hiddenAll = useSettings((s) => s.hiddenModels ?? {})
  const orderAll = useSettings((s) => s.modelOrder ?? {})
  const local = useLocal((s) => s.models)
  const [showOlder, setShowOlder] = useState(false)
  const needle = query.trim().toLowerCase()

  const pick = (r: Row) => {
    if (!c.live) {
      if (r.provider !== c.provider) target.setProvider(r.provider, r.model)
      else target.setModel(r.model)
    } else if (r.provider === c.provider) target.setModel(r.model)
    else {
      target.continueIn?.(r.provider, r.model)
      close()
    }
  }

  const view = useMemo(() => {
    let note: [string, string] | null = null
    let intro: string | null = null
    if (tab.kind === 'agent' && !needle) {
      const p = providers.find((x) => x.id === tab.id)
      if (p && !providerAvailable(p))
        note = [tf('{} is not available', p.label), p.error || t("Not installed on this computer, or it can't start")]
      else if (p && c.live && p.id !== c.provider)
        intro = tf('Switch to {}: hand off here or in a clean conversation', p.label)
    }
    let hadModels = false
    let rows: Row[] = []
    for (const p of providers.filter(providerAvailable)) {
      let own = rowsOf(p, local)
      // The conversation's own model stays listed even when the agent no
      // longer reports it (Grok Build's list before it is asked again).
      if (p.id === c.provider && c.model && !own.some((r) => r.model === c.model))
        own.push({
          provider: p.id,
          agent: p.label,
          model: c.model,
          name: modelLabel(c, p, local),
          gateway: false,
          subscription: false,
        })
      if (tab.kind === 'agent' && tab.id === p.id && own.length) hadModels = true
      const hidden = hiddenAll[p.id] ?? []
      const order = orderAll[p.id] ?? []
      const rank = (id: string) => {
        const i = order.indexOf(id)
        return i < 0 ? Number.MAX_SAFE_INTEGER : i
      }
      const group = tab.kind !== 'favorites' && !needle
      own = own
        .map((r, i) => [r, i] as const)
        .sort(([a, ia], [b, ib]) => {
          const fa = group && favs.includes(keyOf(a)) ? 0 : 1
          const fb = group && favs.includes(keyOf(b)) ? 0 : 1
          return fa - fb || rank(a.model) - rank(b.model) || ia - ib
        })
        .map(([r]) => r)
      for (const r of own) {
        const current = r.provider === c.provider && r.model === c.model
        if (hidden.includes(r.model) && !current) continue
        const keep = needle
          ? r.name.toLowerCase().includes(needle) ||
            r.model.toLowerCase().includes(needle) ||
            r.agent.toLowerCase().includes(needle)
          : tab.kind === 'favorites'
            ? favs.includes(keyOf(r))
            : r.provider === tab.id
        if (keep) rows.push(r)
      }
    }
    if (note) return { note, rows: [], earlier: [], intro }
    if (!rows.length) {
      const why =
        !needle && tab.kind === 'favorites'
          ? t('No favorites yet')
          : !needle && hadModels
            ? t('All models are hidden in Settings')
            : t('No matching models')
      return { note: [why, ''] as [string, string], rows: [], earlier: [], intro }
    }
    rows = [...rows].sort((a, b) => Number(a.gateway) - Number(b.gateway))
    if (needle) rows = [...rows].sort((a, b) => Number(!favs.includes(keyOf(a))) - Number(!favs.includes(keyOf(b))))
    let older_ = new Set<string>()
    if (tab.kind === 'agent' && tab.id === 'claude' && !needle && !(orderAll.claude ?? []).length) {
      const selected = c.model ?? ''
      const own = localModels('claude', local)
      older_ = own
        ? new Set(rows.filter((r) => r.model !== selected && !own.some((m) => m.main && m.id === r.model)).map(keyOf))
        : olderRows(rows, selected)
      for (const f of favs) older_.delete(f)
    }
    const earlier = rows.filter((r) => older_.has(keyOf(r)))
    rows = rows
      .filter((r) => !older_.has(keyOf(r)))
      .filter((r) => r.provider !== 'claude' || !ALIASES.includes(r.model) || c.model === r.model || !!needle)
    return { note: null, rows, earlier, intro }
  }, [tab, needle, providers, local, favs, hiddenAll, orderAll, c.live, c.provider, c.model])

  const shown = showOlder ? [...view.rows, ...view.earlier] : view.rows
  const numbered = shown.slice(0, 9)

  // ⌘1…⌘9 pick while it is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey || e.shiftKey || e.altKey || e.ctrlKey) return
      const n = Number(e.key)
      if (!Number.isInteger(n) || n < 1 || n > 9) return
      const r = numbered[n - 1]
      if (!r) return
      e.preventDefault()
      e.stopPropagation()
      pick(r)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  })

  if (view.note)
    return (
      <div className="flex flex-1 flex-col gap-1 p-4">
        <div className="text-[13px] text-muted-foreground">{view.note[0]}</div>
        {view.note[1] && <div className="text-[12px] text-muted-foreground/70">{view.note[1]}</div>}
      </div>
    )
  const showAgent = !!needle || tab.kind === 'favorites'
  let gatewayHeading = false
  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto py-1.5 pr-px pl-2">
      {view.intro && <div className="px-2 py-1 text-[12px] text-muted-foreground">{view.intro}</div>}
      <div className="flex flex-col gap-0.5">
        {view.rows.map((r) => {
          const heading = r.gateway && !gatewayHeading && tab.kind === 'agent' && !needle
          if (heading) gatewayHeading = true
          return (
            <div key={keyOf(r)}>
              {heading && (
                <div className="flex flex-col gap-0.5 px-2 pt-3 pb-1 text-[12px] text-muted-foreground/70">
                  <span className="font-medium">{t('Through Magpie')}</span>
                  <span>{t("Still this agent's harness; the requests go to another provider")}</span>
                </div>
              )}
              <ModelRow
                r={r}
                selected={r.provider === c.provider && r.model === c.model}
                showAgent={showAgent}
                starred={favs.includes(keyOf(r))}
                n={numbered.indexOf(r) + 1}
                onPick={() => pick(r)}
              />
            </div>
          )
        })}
        {showOlder &&
          view.earlier.map((r) => (
            <ModelRow
              key={keyOf(r)}
              r={r}
              selected={false}
              showAgent={false}
              starred={favs.includes(keyOf(r))}
              n={numbered.indexOf(r) + 1}
              onPick={() => pick(r)}
            />
          ))}
        {view.earlier.length > 0 && (
          <button
            type="button"
            onClick={() => setShowOlder(!showOlder)}
            className="flex h-8 items-center rounded-sm px-2 text-left text-[14px] text-muted-foreground hover:bg-foreground/[0.09] hover:text-foreground"
          >
            {showOlder ? t('Show less') : t('Show more')}
          </button>
        )}
      </div>
    </div>
  )
}

function ModelRow({
  r,
  selected,
  showAgent,
  starred,
  n,
  onPick,
}: {
  r: Row
  selected: boolean
  showAgent: boolean
  starred: boolean
  n: number
  onPick: () => void
}) {
  return (
    <div
      className="group/row flex min-h-8 items-center gap-1.5 rounded-sm pr-2 hover:bg-foreground/[0.09]"
      data-testid="model-row"
    >
      <button
        type="button"
        onClick={onPick}
        className="flex h-8 min-w-0 flex-1 items-center gap-2 pl-2 text-left outline-none"
      >
        <Mark provider={r.provider} size={19} />
        <span className="min-w-0 shrink truncate text-[14px]">{r.name}</span>
        {selected && <Check className="size-3.5 shrink-0 text-muted-foreground" />}
        {r.subscription && (
          <span className="shrink-0 rounded-sm border border-warning/50 px-1 text-[10px] leading-[14px] text-warning">
            {t('Subscription')}
          </span>
        )}
        {showAgent && <span className="truncate text-[12px] text-muted-foreground/70">{r.agent}</span>}
        <span className="flex-1" />
      </button>
      <button
        type="button"
        aria-label={starred ? t('Unstar') : t('Star')}
        onClick={() => toggleFavoriteModel(keyOf(r))}
        className={cn(
          'flex size-6 items-center justify-center rounded-md hover:bg-foreground/[0.08]',
          starred ? 'opacity-100' : 'opacity-0 group-hover/row:opacity-100',
        )}
      >
        <Star className={cn('size-3', starred ? 'fill-warning text-warning' : 'text-muted-foreground')} />
      </button>
      {n > 0 && (
        <kbd className="flex h-5 min-w-5 items-center justify-center rounded-sm bg-foreground/[0.07] px-1 font-sans text-[13px] font-medium text-muted-foreground">
          ⌘{n}
        </kbd>
      )}
    </div>
  )
}

function Reasoning({ target }: { target: ControlTarget }) {
  const c = target.controls
  const providers = useApp((s) => s.providers)
  const local = useLocal((s) => s.models)
  const provider = providers.find((p) => p.id === c.provider)
  const opts = thinkingOptions(provider, c.model, local)
  const def = defaultThinking(provider, c.model, local)
  const current = c.thinking ?? def ?? opts[0]?.id
  const model = c.model ? modelLabel(c, provider, local) : ''
  return (
    <div className="flex w-48 shrink-0 flex-col border-l border-border/70 bg-foreground/[0.025]">
      <div className="px-4 pt-2.5">
        <div className="flex h-[33px] items-center gap-2 border-b border-border/70 pb-1.5">
          <span className="shrink-0 text-[14px] whitespace-nowrap text-muted-foreground">{t('Reasoning')}</span>
          <span className="flex-1" />
          <span className="min-w-0 truncate text-[13px] text-muted-foreground">{model}</span>
        </div>
      </div>
      <div className="scroll-thin flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 pt-2.5 pb-1.5">
        {opts.length === 0 && (
          <div className="flex h-8 items-center px-2 text-[14px] text-muted-foreground">{t('No effort levels')}</div>
        )}
        {opts.map((o) => (
          <button
            key={o.id}
            type="button"
            title={o.description || undefined}
            onClick={() => target.setThinking(o.id)}
            className="flex h-8 items-center gap-2 rounded-sm px-2 text-left hover:bg-foreground/[0.09]"
          >
            <span className="min-w-0 flex-1 truncate text-[14px]">{t(o.label)}</span>
            {current === o.id ? (
              <Check className="size-3.5" />
            ) : def === o.id ? (
              <span className="text-[13px] text-muted-foreground/70">{t('Default')}</span>
            ) : null}
          </button>
        ))}
      </div>
    </div>
  )
}

function Segments({
  items,
}: {
  items: { label: string; glyph?: React.ReactNode; title?: string; on: boolean; press: () => void }[]
}) {
  return (
    <div className="flex rounded-lg bg-foreground/5 p-0.5">
      {items.map((s) => (
        <button
          key={s.label}
          type="button"
          aria-pressed={s.on}
          aria-label={s.label}
          title={s.title || undefined}
          onClick={s.press}
          className={cn(
            'flex h-6 items-center justify-center gap-1 rounded-md px-2 text-[13px] hover:bg-accent/70 hover:text-foreground [&_svg]:size-3',
            s.on ? 'bg-foreground/10 text-foreground' : 'text-muted-foreground',
          )}
        >
          {s.glyph}
          {s.label}
        </button>
      ))}
    </div>
  )
}

function Footer({ target }: { target: ControlTarget }) {
  const c = target.controls
  const provider = useApp((s) => s.providers).find((p) => p.id === c.provider)
  const local = useLocal((s) => s.models)
  // A speed choice shows only the speeds this model has, and not at all where it has none.
  const speeds = speedOptions(provider, c.model, local)
  return (
    <div className="flex min-h-[45px] flex-wrap items-center gap-2 border-t border-border/70 bg-foreground/[0.025] px-3 py-2">
      {c.provider === 'codex' && <CodexBehind />}
      {c.features.map((f) =>
        f.type === 'toggle' && isSpeed(f.id) ? (
          <Segments
            key={f.id}
            items={[
              { label: t('Standard'), on: f.value !== true, press: () => target.setFeature(f.id, false) },
              { label: t('Fast'), glyph: <Zap />, on: f.value === true, press: () => target.setFeature(f.id, true) },
            ]}
          />
        ) : f.type === 'select' && isSpeed(f.id) ? (
          speeds.length > 0 && (
            <Segments
              key={f.id}
              items={[{ id: 'default', label: 'Standard', description: '' }, ...speeds].map((o) => ({
                label: t(o.label),
                title: o.description ? t(o.description) : undefined,
                glyph: o.id !== 'default' ? <Zap /> : undefined,
                on: speedFor(f.value, speeds) === o.id,
                press: () => target.setFeature(f.id, o.id),
              }))}
            />
          )
        ) : f.type === 'toggle' ? (
          <Tooltip key={f.id}>
            <TooltipTrigger asChild>
              <div>
                <Segments
                  items={[
                    {
                      label: t(f.label),
                      glyph: f.id === 'sandbox' ? <Shield /> : <Workflow />,
                      on: f.value === true,
                      press: () => target.setFeature(f.id, f.value !== true),
                    },
                  ]}
                />
              </div>
            </TooltipTrigger>
            {f.description && <TooltipContent side="top">{t(f.description)}</TooltipContent>}
          </Tooltip>
        ) : (
          <Tooltip key={f.id}>
            <TooltipTrigger asChild>
              <div>
                <Segments
                  items={f.options.map((o) => ({
                    label: t(o.label),
                    glyph:
                      isSpeed(f.id) && o.id !== 'default' ? (
                        <Zap />
                      ) : f.id === 'agent' && o.id !== 'default' ? (
                        <Bot />
                      ) : undefined,
                    on: f.value === o.id,
                    press: () => target.setFeature(f.id, o.id),
                  }))}
                />
              </div>
            </TooltipTrigger>
            {f.description && <TooltipContent side="top">{t(f.description)}</TooltipContent>}
          </Tooltip>
        ),
      )}
    </div>
  )
}

/** `0.171.0` from a version line (`codex-cli 0.171.0`). */
const versionOf = (text: string | undefined): string | null => /(\d+(?:\.\d+)+)/.exec(text ?? '')?.[1] ?? null

/** Whether version `a` is newer than `b`, by their numbers. */
export function newerVersion(a: string, b: string): boolean {
  const x = a.split('.').map(Number)
  const y = b.split('.').map(Number)
  for (let i = 0; i < Math.max(x.length, y.length); i++)
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0)
  return false
}

/** Codex older than its model list: what a refused model means. */
function CodexBehind() {
  const catalog = versionOf(useLocal((s) => s.codexCatalog) ?? undefined)
  const diagnostic = usePages((s) => s.diagnostics.codex)
  useEffect(() => {
    if (!diagnostic && onThisMac()) void loadDiagnostic('codex')
  }, [diagnostic])
  const installed = diagnostic && diagnostic !== 'loading' ? versionOf(diagnostic.version) : null
  if (!onThisMac() || !catalog || !installed || !newerVersion(catalog, installed)) return null
  return (
    <div className="flex w-full items-start gap-1.5 text-[12px] text-warning">
      <TriangleAlert className="mt-0.5 size-3 shrink-0" />
      <span className="flex-1">
        {tf(
          'This Codex CLI ({}) is older than the Codex its model list came from ({}): the newest models may be refused until it is updated',
          installed,
          catalog,
        )}{' '}
        {t('(Settings → Coding agents)')}
      </span>
    </div>
  )
}

const modeIcon = (id: string) => {
  const l = id.toLowerCase()
  if (fullAccess(id)) return ShieldOff
  if (l.includes('accept') || l.includes('edit') || l.includes('auto')) return PenLine
  if (l.includes('plan')) return ListTodo
  return Lock
}

/** The access mode beside the model: its glyph and name (full access in the warning colour), opening its choices upward. */
export function AccessMode({ target }: { target: ControlTarget }) {
  const c = target.controls
  const [open, setOpen] = useState(false)
  useZh()
  useEffect(() => {
    const onOpen = () => setOpen(true)
    window.addEventListener(OPEN_MODE_MENU, onOpen)
    return () => window.removeEventListener(OPEN_MODE_MENU, onOpen)
  }, [])
  if (!c.modes.length) return null
  const current = c.modes.find((o) => o.id === c.mode) ?? c.modes[0]
  const Icon = modeIcon(current.id)
  const warn = fullAccess(current.id)
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={t('Mode')}
          className={cn(
            'flex h-7 min-w-0 shrink-0 items-center gap-1.5 rounded-full px-2 text-[13px] outline-none hover:bg-accent/70 data-[state=open]:bg-accent/70',
            warn ? 'text-warning' : 'text-muted-foreground hover:text-foreground',
          )}
        >
          <Icon className="size-3.5" />
          {/* Under a narrow composer, the mode's mark alone. */}
          <span className="truncate @max-[420px]/controls:hidden">{t(current.label)}</span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="end" className="max-w-[calc(100vw-24px)] min-w-64 p-1.5">
        <DropdownMenuLabel className="px-2 pt-1 pb-1.5 text-[12px] font-medium text-muted-foreground">
          {t('Mode')}
        </DropdownMenuLabel>
        {c.modes.map((o) => {
          const Glyph = modeIcon(o.id)
          return (
            <DropdownMenuItem key={o.id} onSelect={() => target.setMode(o.id)} className="items-center gap-3 px-2 py-2">
              <Glyph className="size-4 text-muted-foreground" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-[13.5px]">{t(o.label)}</span>
                {o.description && (
                  <span className="text-[12px] whitespace-nowrap text-muted-foreground">{t(o.description)}</span>
                )}
              </span>
              <Check className={cn('size-4', c.mode === o.id ? 'opacity-100' : 'opacity-0')} />
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
