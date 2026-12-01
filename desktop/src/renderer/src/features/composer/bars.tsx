// What stands around the message box, as the NSH app's composer has it:
// the queue over it, the send-as menu and the stop square in it, under it
// where the agent works and its context, a plan near its limit over it, a
// session open elsewhere, and a chip's preview.

import { ArrowUp, ChevronDown, ChevronUp, Clock, FileText, Folder, GitBranch, History, ImageIcon, Monitor, Pencil, TerminalSquare, Trash2, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Dialog as D } from 'radix-ui'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { isZh, t, tf, useZh } from '@/i18n'
import { type Agent, isRunning } from '@/lib/model'
import { useRegistry } from '@/lib/registry'
import { cn } from '@/lib/utils'
import { client, onConnected, showPage, useApp } from '@/store/app'
import { openPanel } from '@/store/layout'
import { type SendBehavior, useSettings } from '@/store/settings'
import { useHosts } from '../hosts/store'
import { type ProviderUsage, usageOf } from '../pages/records'
import { closeElsewhere, removeAttachment, useConversation } from '../conversation/store'
import type { Queued } from '../conversation/lib'
import { useComposerUi } from './attach'
import { editQueued, steerQueued, unqueue } from './actions'
import { chipName, segments } from './doc'

const NO_QUEUE: Queued[] = []

/** An attachment's chip in a sent or queued line: a thumbnail or a file's glyph, and its name. */
export function SentChip({ name, thumb }: { name: string; thumb?: string }) {
  return (
    <span className="mx-0.5 inline-flex h-[18px] shrink-0 items-center gap-1 rounded-md border border-primary/20 bg-primary/[0.06] pr-[7px] pl-[3px] align-middle text-[13px] leading-4">
      {thumb ? <img src={thumb} alt="" className="size-3.5 rounded-[3px] object-cover" /> : <FileText className="ml-[3px] size-[13px] text-muted-foreground" />}
      <span className="truncate">{chipName(name)}</span>
    </span>
  )
}

function RowButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" aria-label={label} onClick={onClick} className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent/70 hover:text-foreground [&_svg]:size-3.5">
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

/**
 * The messages queued for the agent, each to edit, steer or take back: one
 * card over the composer, what becomes of them said once; two or more fold
 * to the one sent next.
 */
export function QueueTrack({ agent }: { agent: Agent }) {
  const queue = useConversation((s) => s.queues[agent.id] ?? NO_QUEUE)
  const held = useConversation((s) => !!s.held[agent.id])
  const [open, setOpen] = useState(false)
  useZh()
  if (!queue.length) return null
  const many = queue.length > 1
  const shown = many && !open ? queue.slice(0, 1) : queue
  const state = held
    ? t('Queued · paused — Esc to edit, send to continue')
    : many
      ? tf('Queued · {}, sent one by one as each turn ends', queue.length)
      : t('Queued · sent when this turn ends')
  return (
    <div className="mb-2 rounded-[14px] border bg-card px-3 py-1" data-testid="queue">
      <button
        type="button"
        onClick={() => many && setOpen(!open)}
        className="flex h-6 w-full items-center gap-1.5 rounded-lg text-left hover:bg-accent/50"
      >
        <History className="size-3 text-muted-foreground/70" />
        <span className="min-w-0 flex-1 truncate text-[12px] text-muted-foreground/70">{state}</span>
        {many && <ChevronDown className={cn('size-3 text-muted-foreground/70 transition-transform', open && 'rotate-180')} />}
      </button>
      {shown.map((m) => {
        const thumbs: [string, string | undefined][] = [
          ...m.images.map((i): [string, string | undefined] => [i.name, `data:${i.mime};base64,${i.data}`]),
          ...m.attachments.map((a): [string, string | undefined] => [String(a.fileName ?? ''), undefined]),
        ]
        const line = segments(m.text).map((s, i) => {
          if ('text' in s) return <span key={i} className="truncate">{s.text.replace(/\n/g, ' ')}</span>
          const at = thumbs.findIndex(([n]) => n.replace(/[[\]\n]/g, ' ').trim() === s.chip)
          const thumb = at >= 0 ? thumbs.splice(at, 1)[0][1] : undefined
          return <SentChip key={i} name={s.chip} thumb={thumb} />
        })
        return (
          <div key={m.id} className="flex min-h-8 items-center gap-0.5">
            <div className="flex min-w-0 flex-1 items-center overflow-hidden text-[13px] whitespace-nowrap text-muted-foreground">
              {line}
              {thumbs.map(([name, thumb]) => (
                <SentChip key={name} name={name} thumb={thumb} />
              ))}
            </div>
            <RowButton label={t('Edit')} onClick={() => editQueued(agent.id, m.id)}>
              <Pencil />
            </RowButton>
            <RowButton label={t('Steer')} onClick={() => steerQueued(agent.id, m.id)}>
              <ArrowUp />
            </RowButton>
            <RowButton label={t('Take back')} onClick={() => unqueue(agent.id, m.id)}>
              <X />
            </RowButton>
          </div>
        )
      })}
    </div>
  )
}

const WORDS: Record<SendBehavior, [string, string]> = {
  steer: ['Steer', 'Into this turn, now'],
  interrupt: ['Interrupt', 'Stop this turn and send'],
  queue: ['Queue', 'After this turn ends'],
}

/** While the agent works and there is a message: how it goes, this once, the setting's way checked. */
export function SendAs({ onSend }: { onSend: (behavior: SendBehavior) => void }) {
  const now = useSettings((s) => s.sendBehavior)
  useZh()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={t('Send as')}
          className="flex h-7 shrink-0 items-center gap-0.5 rounded-full pr-1.5 pl-2 text-[13px] text-muted-foreground outline-none hover:bg-accent/70 data-[state=open]:bg-accent/70"
        >
          {t(WORDS[now][0])}
          <ChevronUp className="size-[13px] text-muted-foreground/70" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="end" className="min-w-52 p-1.5">
        {(Object.keys(WORDS) as SendBehavior[]).map((b) => (
          <DropdownMenuItem key={b} onSelect={() => onSend(b)} className="items-center gap-3 px-2 py-2">
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="text-[13.5px]">{t(WORDS[b][0])}</span>
              <span className="text-[12px] text-muted-foreground">{t(WORDS[b][1])}</span>
            </span>
            {b === now && <span className="text-[13px]">✓</span>}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * Over the composer of a conversation whose Claude Code session runs in
 * the background on this Mac: messages from here fail while it does.
 */
export function ElsewhereBar({ agent }: { agent: Agent }) {
  const elsewhere = useConversation((s) => !!agent.sessionId && s.elsewhere.includes(agent.sessionId))
  const [closing, setClosing] = useState(false)
  useZh()
  if (!elsewhere || !agent.sessionId || isRunning(agent) || agent.provider !== 'claude') return null
  const session = agent.sessionId
  return (
    <div className="mb-2 flex items-center gap-3 rounded-2xl border bg-card px-3 py-2" data-testid="elsewhere">
      <TerminalSquare className="size-[15px] shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 text-[13px] text-muted-foreground">
        {tf('Open in a Claude Code background session ({}): messages sent here fail until it is closed there', session.slice(0, 8))}
      </span>
      <Button
        size="sm"
        variant="outline"
        disabled={closing}
        onClick={() => {
          setClosing(true)
          void closeElsewhere(session).finally(() => setClosing(false))
        }}
      >
        {t('Close it there')}
      </Button>
    </div>
  )
}

/** Where the agent works, under the composer at its left: the computer, the folder, the branch, the changes. */
export function ContextBar({ agent }: { agent: Agent }) {
  const ws = useApp((s) => (agent.workspaceId ? s.workspaces[agent.workspaceId] : undefined))
  const conn = useApp((s) => s.conn)
  const hosts = useHosts((s) => s.state)
  useZh()
  const named = hosts ? [...hosts.spaces, ...hosts.hosts].find((h) => h.current && h.id !== null) : undefined
  const host = named?.name || (conn.status === 'open' && conn.hostname ? conn.hostname : t('This Mac'))
  const dir = ws?.directory ?? agent.cwd
  const folder = dir.replace(/\/+$/, '').split('/').pop() ?? ''
  const item = (Icon: typeof Monitor, label: string) => (
    <span className="flex min-w-0 shrink items-center gap-1.5" title={label}>
      <Icon className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="truncate text-[13px] text-muted-foreground">{label}</span>
    </span>
  )
  const changed = (ws?.additions ?? 0) + (ws?.deletions ?? 0) > 0
  // The review area's branch control, when it puts one here; else the branch, plain.
  const slot = useRegistry((s) => s.headerItems.find((i) => i.slot === 'composer'))
  return (
    <div className="flex min-w-0 flex-1 items-center gap-3 overflow-hidden px-2" data-testid="context-bar">
      {item(Monitor, host)}
      {item(Folder, folder)}
      {ws && slot ? <slot.component workspace={ws} /> : ws?.branch && item(GitBranch, ws.branch)}
      {changed && (
        <button
          type="button"
          aria-label={t('Show changes')}
          onClick={() => openPanel('changes', 'right')}
          className="flex h-6 shrink-0 items-center gap-1.5 rounded-md bg-success/[0.08] px-2 font-mono text-[13px] hover:bg-success/[0.14]"
        >
          <span className="text-success">+{ws?.additions}</span>
          <span className="text-destructive">−{ws?.deletions}</span>
        </button>
      )}
    </div>
  )
}

/** A count of tokens, short, as the language writes it: `6.1万` / `100万`, `61K` / `1M`. */
export function tokens(n: number, zh = isZh()): string {
  if (zh && n >= 10_000) {
    const w = n / 10_000
    return `${(w >= 100 ? w.toFixed(0) : w.toFixed(1)).replace(/\.0$/, '')}万`
  }
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1).replace(/\.0$/, '')}K`
  return String(n)
}

/** Amber from 80%, red from 90%. */
const tone = (pct: number) => (pct >= 90 ? 'text-destructive' : pct >= 80 ? 'text-warning' : 'text-muted-foreground')

/** A 14-point ring filled to `pct`, in the text colour. */
export function Ring({ pct, className }: { pct: number; className?: string }) {
  const r = 6
  const c = 2 * Math.PI * r
  const on = (c * Math.min(100, Math.max(0, pct))) / 100
  return (
    <svg viewBox="0 0 16 16" className={cn('size-3.5 shrink-0', className)} aria-hidden>
      <circle cx="8" cy="8" r={r} fill="none" stroke="currentColor" strokeOpacity="0.22" strokeWidth="2.5" />
      <circle cx="8" cy="8" r={r} fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeDasharray={`${on.toFixed(2)} ${c.toFixed(2)}`} transform="rotate(-90 8 8)" />
    </svg>
  )
}

/** The agent's context beside its controls: a ring and its percentage; under the pointer a card with the tokens. */
export function ContextMeter({ agent }: { agent: Agent }) {
  useZh()
  if (!agent.contextUsed || !agent.contextMax) return null
  const pct = Math.min(100, Math.max(0, (agent.contextUsed / agent.contextMax) * 100))
  const label = `${pct.toFixed(0)}%`
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={() => showPage('usage')}
          aria-label={tf('{}% context used', pct.toFixed(0))}
          className={cn('flex h-7 shrink-0 items-center gap-[5px] rounded-full px-1.5 hover:bg-accent/70', tone(pct))}
        >
          <Ring pct={pct} />
          <span className="font-mono text-[12px]">{label}</span>
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" className="w-[260px] rounded-lg border bg-card px-4 py-3 text-foreground shadow-md">
        <div className="flex flex-col gap-2">
          <div className="flex items-center">
            <span className="flex-1 text-[13px] font-semibold">{t('Context')}</span>
            <span className="text-[12px] text-muted-foreground">{tf('{}% used', pct.toFixed(0))}</span>
          </div>
          <div className="h-[5px] rounded-full bg-muted">
            <div className={cn('h-full rounded-full', pct >= 80 ? (pct >= 90 ? 'bg-destructive' : 'bg-warning') : 'bg-muted-foreground')} style={{ width: `${pct}%` }} />
          </div>
          <span className="text-[12px] text-muted-foreground">
            {tokens(agent.contextUsed)} / {tokens(agent.contextMax)}
          </span>
        </div>
      </TooltipContent>
    </Tooltip>
  )
}

// ---------------------------------------------------------------------------
// A plan near its limit

const useLimits = create_()

function create_() {
  // A small store of the providers' plan readings, refreshed now and then.
  let list: ProviderUsage[] = []
  const listeners = new Set<() => void>()
  const load = () =>
    client
      .request('provider.usage.list.request', {}, 90_000)
      .then((p) => {
        list = usageOf(p)
        listeners.forEach((l) => l())
      })
      .catch(() => {})
  let started = false
  return {
    get: () => list,
    subscribe(l: () => void) {
      if (!started) {
        started = true
        onConnected(() => void load())
        setInterval(() => void load(), 10 * 60_000)
      }
      listeners.add(l)
      return () => listeners.delete(l)
    },
  }
}

/** The provider's window of `seconds` (`5h`, `week`), its used percentage and when it resets. */
function limitWindow(p: ProviderUsage, seconds: number): { pct: number; resets?: number } | null {
  const length = (id: string, label: string) => {
    const s = `${id} ${label}`.toLowerCase()
    if (/five_hour|5h|5-hour|session/.test(s)) return 5 * 3600
    if (/week|seven_day|7d/.test(s)) return 7 * 86_400
    return null
  }
  const w = p.windows
    .filter((x) => x.used !== undefined && length(x.id, x.label) === seconds)
    .sort((a, b) => a.id.length - b.id.length)[0]
  if (!w || w.used === undefined) return null
  const resets = w.resetsAt ? Date.parse(w.resetsAt) : Number.NaN
  return { pct: w.used, resets: Number.isFinite(resets) ? resets : undefined }
}

const heard = new Set<string>()

/** Over the composer, as Claude Code's: once the agent's plan is near a limit, which and when it starts again. */
export function LimitBanner({ provider }: { provider: string }) {
  const [, tick] = useState(0)
  useZh()
  useEffect(() => {
    const off = useLimits.subscribe(() => tick((n) => n + 1))
    return () => {
      off()
    }
  }, [])
  const p = useLimits.get().find((x) => x.id === provider)
  if (!p) return null
  const found = (
    [
      ['Approaching your 5-hour limit', "You've reached your 5-hour limit", 5 * 3600, '5h'],
      ['Approaching your weekly limit', "You've reached your weekly limit", 7 * 86_400, 'week'],
    ] as const
  )
    .map(([near, at, len, key]) => ({ near, at, key, w: limitWindow(p, len) }))
    .filter((x) => x.w && x.w.pct >= 80)
    .sort((a, b) => (b.w?.pct ?? 0) - (a.w?.pct ?? 0))[0]
  if (!found?.w) return null
  const id = `${provider}:${found.key}:${found.w.resets ?? ''}`
  if (heard.has(id)) return null
  const reached = found.w.pct >= 100
  let when = ''
  if (found.w.resets) {
    const d = new Date(found.w.resets)
    const pad = (n: number) => String(n).padStart(2, '0')
    const soon = found.w.resets - Date.now() < 20 * 3600_000
    when = soon ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  }
  return (
    <div className="mb-2 flex h-10 items-center gap-2 rounded-xl border bg-card pr-1 pl-3" data-testid="limit-banner">
      <Clock className={cn('size-[15px]', reached ? 'text-destructive' : 'text-muted-foreground')} />
      <span className="shrink-0 text-[13px]">{t(reached ? found.at : found.near)}</span>
      {when && <span className="truncate text-[13px] text-muted-foreground">{tf('Resets at {}', when)}</span>}
      <span className="flex-1" />
      <Button size="sm" variant="secondary" onClick={() => showPage('usage')}>
        {t('View usage')}
      </Button>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={t('Close')}
        onClick={() => {
          heard.add(id)
          tick((n) => n + 1)
        }}
      >
        <X />
      </Button>
    </div>
  )
}

// ---------------------------------------------------------------------------
// A chip's preview

/** A size for people: bytes, KB or MB. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** A picture fills the window over a dim; a file shows a card with its type, size and state, and Remove. */
export function ChipPreview() {
  const preview = useComposerUi((s) => s.preview)
  const a = useConversation((s) => (preview ? s.attachments[preview.key]?.find((x) => x.id === preview.id) : undefined))
  useZh()
  const close = () => useComposerUi.setState({ preview: null })
  useEffect(() => {
    if (preview && !a) close()
  }, [preview, a])
  if (!preview || !a) return null
  if (a.kind === 'image')
    return (
      <D.Root open onOpenChange={(open) => !open && close()}>
        <D.Portal>
          <D.Overlay className="fixed inset-0 z-50 bg-black/[0.78]" onClick={close} />
          <D.Content className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-3 px-12 pt-12 pb-8 outline-none" onClick={close}>
            <D.Title className="sr-only">{a.name}</D.Title>
            <D.Description className="sr-only">{a.name}</D.Description>
            <img src={a.url} alt={a.name} className="min-h-0 max-w-full flex-1 object-contain" />
            <span className="truncate text-[13px] text-white">{a.name}</span>
          </D.Content>
        </D.Portal>
      </D.Root>
    )
  const uploading = a.status === 'uploading'
  return (
    <D.Root open onOpenChange={(open) => !open && close()}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-50 bg-black/30" />
        <D.Content className="fixed top-1/2 left-1/2 z-50 flex w-[360px] max-w-[92vw] -translate-x-1/2 -translate-y-1/2 flex-col gap-4 rounded-[22px] border bg-popover p-6 shadow-xl outline-none">
          <div className="flex items-center gap-3">
            <span className="flex size-9 items-center justify-center rounded-lg bg-primary/[0.08]">
              {a.mime.startsWith('image/') ? <ImageIcon className="size-[18px] text-primary" /> : <FileText className="size-[18px] text-primary" />}
            </span>
            <D.Title className="line-clamp-2 flex-1 text-[16px] font-medium">{a.name}</D.Title>
            <D.Description className="sr-only">{a.name}</D.Description>
          </div>
          <div className="flex flex-col gap-2 text-[14px]">
            <div className="flex gap-3">
              <span className="w-16 text-muted-foreground">{t('Type')}</span>
              <span className="selectable flex-1 truncate">{a.mime || t('Unknown')}</span>
            </div>
            <div className="flex gap-3">
              <span className="w-16 text-muted-foreground">{t('Size')}</span>
              <span className="flex-1">{formatSize(a.size)}</span>
            </div>
            <div className="flex gap-3">
              <span className="w-16 text-muted-foreground">{t('Status')}</span>
              <span className={cn('flex-1', uploading ? 'text-muted-foreground' : a.status === 'failed' ? 'text-destructive' : 'text-success')}>
                {uploading ? t('Uploading…') : a.status === 'failed' ? t('Upload failed') : t('Ready to send')}
              </span>
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <Button
              variant="secondary"
              onClick={() => {
                close()
                removeAttachment(preview.key, a.id)
              }}
            >
              <Trash2 />
              {t('Remove file')}
            </Button>
            <Button onClick={close}>{t('Close')}</Button>
          </div>
        </D.Content>
      </D.Portal>
    </D.Root>
  )
}
