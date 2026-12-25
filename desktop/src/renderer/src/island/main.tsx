import { AppWindow, Check, Clock, Hand, Plus, TriangleAlert } from 'lucide-react'
import { StrictMode, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  type IslandPlace,
  type IslandRow,
  type IslandStage,
  type IslandState,
  NEW_CONVERSATION,
  OPEN_ARIES,
} from '../../../shared/island'
import { ProviderMark } from '@/features/ProviderMark'
import { cn } from '@/lib/utils'
import { drawTrayImage } from './trayImage'
import './island.css'

const bridge = window.island!

const WING = 36
const OPEN_WIDTH = 440

const ISLAND_STAR =
  'M12,3.4 L15.29,19.95 L4.56,7.05 L20.6,12 L4.56,16.95 L15.29,4.05 L12,20.6 L8.71,4.05 L19.44,16.95 L3.4,12 L19.44,7.05 L8.71,19.95 Z'

const WORDS = {
  waiting: ['Needs approval', '需要允许'],
  question: ['Has a question', '需要回答'],
  running: ['Running', '运行中'],
  failed: ['Failed', '失败'],
  limited: ['Usage limit', '用量限制'],
  done: ['Done', '已完成'],
  allow: ['Allow', '允许'],
  deny: ['Deny', '拒绝'],
  quiet: ['Nothing running or waiting', '没有进行中的会话'],
  quietHint: ['Agents show up here as they work', '代理开始工作时会出现在这里'],
  newChat: NEW_CONVERSATION,
  openAries: OPEN_ARIES,
  quotaLeft: ['Quota left', '剩余额度'],
} as const
const word = (key: keyof typeof WORDS, zh: boolean) => WORDS[key][zh ? 1 : 0]

const TONE: Record<IslandStage, string> = {
  waiting: 'text-amber-400',
  question: 'text-amber-400',
  running: 'text-sky-400',
  failed: 'text-red-400',
  limited: 'text-zinc-300',
  done: 'text-emerald-400',
}

function IslandMark({ animate = false, className }: { animate?: boolean; className?: string }) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const stroke = `url(#${id})`
  return (
    <svg viewBox="0 0 24 24" className={cn('size-4 shrink-0', className)} aria-hidden>
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#ffe6d3" />
          <stop offset=".5" stopColor="#f6a073" />
          <stop offset="1" stopColor="#e06a40" />
        </linearGradient>
      </defs>
      <g
        className={animate ? 'island-mark-spin' : undefined}
        fill="none"
        stroke={stroke}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <circle cx="12" cy="12" r="9.2" strokeWidth="1.7" />
        <path d={ISLAND_STAR} strokeWidth="1.25" opacity=".9" />
      </g>
    </svg>
  )
}

function StageIcon({
  stage,
  animate = false,
  className,
}: {
  stage: IslandStage
  animate?: boolean
  className?: string
}) {
  if (stage === 'running') return <IslandMark animate={animate} className={className} />
  if (stage === 'waiting' || stage === 'question')
    return <Hand className={cn(animate && 'hand-wave', 'size-4 shrink-0', TONE[stage], className)} strokeWidth={2.4} />
  const Glyph = stage === 'failed' ? TriangleAlert : stage === 'limited' ? Clock : Check
  return <Glyph className={cn('size-4 shrink-0', TONE[stage], className)} strokeWidth={2.4} />
}

function since(row: IslandRow, now: number): string {
  if (row.stage === 'limited') return ''
  const secs = Math.max(0, Math.floor((now - row.at) / 1000))
  if (row.stage === 'done' || row.stage === 'failed') {
    if (secs < 60) return `${secs}s`
    if (secs < 3600) return `${Math.floor(secs / 60)}m`
    return `${Math.floor(secs / 3600)}h`
  }
  const h = Math.floor(secs / 3600)
  const m = Math.floor((secs % 3600) / 60)
  const s = String(secs % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
}

function Row({ row, zh, now, animate }: { row: IslandRow; zh: boolean; now: number; animate: boolean }) {
  return (
    <div
      role="button"
      onClick={() => bridge.ask({ kind: 'open', agentId: row.id })}
      className="flex flex-col gap-1 rounded-xl px-2.5 py-2 hover:bg-white/[0.08]"
    >
      <div className="flex items-center gap-2.5">
        {row.stage === 'running' ? (
          <ProviderMark family={row.provider} ground="dark" />
        ) : (
          <StageIcon stage={row.stage} animate={animate} />
        )}
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-white">{row.title}</span>
        <span className={cn('shrink-0 text-[11.5px] font-medium', TONE[row.stage])}>{word(row.stage, zh)}</span>
        <span className="w-14 shrink-0 text-right font-mono text-[11px] text-white/45 tabular-nums">
          {since(row, now)}
        </span>
      </div>
      {!!row.detail && <div className="ml-[26px] truncate font-mono text-[11.5px] text-white/50">{row.detail}</div>}
      {row.permissionId && (
        <div className="mt-1 ml-[26px] flex gap-2">
          {(
            [
              [false, word('deny', zh), 'bg-white/15 hover:bg-white/25 text-white'],
              [true, word('allow', zh), 'bg-amber-500 hover:bg-amber-400 text-black'],
            ] as const
          ).map(([allow, label, tone]) => (
            <button
              key={label}
              type="button"
              onClick={(event) => {
                event.stopPropagation()
                bridge.ask({ kind: 'answer', agentId: row.id, permissionId: row.permissionId!, allow })
              }}
              className={cn('h-7 flex-1 rounded-full text-[12.5px] font-semibold', tone)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function Quiet({ zh }: { zh: boolean }) {
  return (
    <div className="flex items-center gap-3 px-2.5 pt-1 pb-2">
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium text-white/85">{word('quiet', zh)}</div>
        <div className="mt-0.5 text-[11.5px] text-white/45">{word('quietHint', zh)}</div>
      </div>
      <button
        type="button"
        onClick={() => bridge.ask({ kind: 'new' })}
        className="flex h-7 shrink-0 items-center gap-1 rounded-full bg-white/12 pr-3 pl-2 text-[12px] font-medium text-white hover:bg-white/20 [&_svg]:size-3.5"
      >
        <Plus />
        {word('newChat', zh)}
      </button>
    </div>
  )
}

const usageTone = (left: number) => (left < 10 ? 'bg-red-400' : left < 25 ? 'bg-amber-400' : 'bg-emerald-400')
const usageText = (left: number) => (left < 10 ? 'text-red-400' : left < 25 ? 'text-amber-400' : 'text-emerald-400')

function Usage({ usage, zh }: { usage: IslandState['usage']; zh: boolean }) {
  if (!usage.length) return null
  return (
    <div className="mx-2.5 mt-1.5 border-t border-white/10 pt-2.5">
      <div className="mb-1.5 text-[11px] text-white/40">{word('quotaLeft', zh)}</div>
      <div className="grid grid-cols-2 gap-x-4 gap-y-1.5">
        {usage.slice(0, 4).map((u) => (
          <div key={u.id} className="flex min-w-0 items-center gap-2">
            <span className="flex w-[84px] shrink-0 items-baseline gap-1 text-[11.5px] text-white/75">
              <span className="min-w-0 truncate">{u.name}</span>
              {u.count && u.count > 1 && (
                <span className="shrink-0 font-mono text-[10px] text-white/45">×{u.count}</span>
              )}
            </span>
            {u.segments && u.segments.length >= 2 ? (
              <span className="flex h-1 flex-1 gap-0.5 overflow-hidden">
                {u.segments.map((seg, idx) => (
                  <span key={idx} className="h-full flex-1 overflow-hidden rounded-full bg-white/10">
                    <span className={cn('block h-full rounded-full', usageTone(seg))} style={{ width: `${seg}%` }} />
                  </span>
                ))}
              </span>
            ) : (
              <span className="h-1 flex-1 overflow-hidden rounded-full bg-white/10">
                <span className={cn('block h-full rounded-full', usageTone(u.left))} style={{ width: `${u.left}%` }} />
              </span>
            )}
            <span className={cn('w-8 shrink-0 text-right font-mono text-[11px]', usageText(u.left))}>{u.left}%</span>
          </div>
        ))}
      </div>
    </div>
  )
}

function RestRight({ state }: { state: IslandState }) {
  const [count, tone] =
    state.waiting > 0
      ? [state.waiting, 'text-amber-400']
      : state.running > 0
        ? [state.running, 'text-sky-400']
        : state.failed > 0
          ? [state.failed, 'text-red-400']
          : state.limited > 0
            ? [state.limited, 'text-zinc-300']
            : [state.done, 'text-emerald-400']
  return <span className={cn('font-mono text-[12px] font-semibold tabular-nums', tone)}>{count}</span>
}

function OpenAries({ zh }: { zh: boolean }) {
  return (
    <button
      type="button"
      onClick={() => bridge.openAries()}
      className="flex h-6 shrink-0 items-center gap-1 rounded-full bg-white/12 pr-2.5 pl-2 text-[12px] font-medium text-white hover:bg-white/20 [&_svg]:size-3.5"
    >
      <AppWindow />
      {word('openAries', zh)}
    </button>
  )
}

function MenuBarPanel({ state, now, hidden }: { state: IslandState | null; now: number; hidden: boolean }) {
  const panel = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = panel.current
    if (!el) return
    const measure = () => bridge.setSize(el.offsetHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const zh = state?.zh ?? false
  const rows = state?.rows ?? []
  const top = rows[0]
  const animate = !hidden
  return (
    <div ref={panel} className="overflow-hidden rounded-[20px] bg-black text-white select-none">
      <div className="flex h-[30px] items-center justify-between px-3">
        <span className="flex items-center gap-2">
          {top ? <StageIcon stage={top.stage} animate={animate} /> : <IslandMark className="size-4" />}
          <span className="text-[12.5px] font-semibold">Aries</span>
          {top && state && <RestRight state={state} />}
        </span>
        <OpenAries zh={zh} />
      </div>
      <div className="flex flex-col px-2 pb-2.5">
        {rows.length ? (
          <div className="flex max-h-[320px] flex-col overflow-y-auto">
            {rows.map((row) => (
              <Row key={row.id} row={row} zh={zh} now={now} animate={animate} />
            ))}
          </div>
        ) : (
          <Quiet zh={zh} />
        )}
        <Usage usage={state?.usage ?? []} zh={zh} />
      </div>
    </div>
  )
}

function Island() {
  const [state, setState] = useState<IslandState | null>(null)
  const [place, setPlace] = useState<IslandPlace | null>(null)
  const [open, setOpen] = useState(false)
  const [hidden, setHidden] = useState(() => document.hidden)
  const [now, setNow] = useState(Date.now())
  const [bodyHeight, setBodyHeight] = useState(0)
  const body = useRef<HTMLDivElement>(null)
  const closing = useRef<number | undefined>(undefined)
  const [bouncing, setBouncing] = useState(false)
  const bump = state?.bump ?? 0
  const hasRows = (state?.rows.length ?? 0) > 0
  const isMenuBar = !!place?.menuBar
  const bodyMounted = !!place && !isMenuBar && open

  useEffect(() => {
    const syncVisibility = () => {
      const nextHidden = document.hidden
      setHidden(nextHidden)
      if (nextHidden) document.documentElement.dataset.hidden = ''
      else delete document.documentElement.dataset.hidden
    }
    syncVisibility()
    document.addEventListener('visibilitychange', syncVisibility)
    const offState = bridge.onState(setState)
    const offPlace = bridge.onPlace(setPlace)
    const offTray = bridge.onTrayDraw((ask) => {
      drawTrayImage(ask).then(
        (url) => bridge.trayImage(ask.key, url),
        (error) => console.warn('tray image', error),
      )
    })
    bridge.ready()
    return () => {
      document.removeEventListener('visibilitychange', syncVisibility)
      offState()
      offPlace()
      offTray()
      clearTimeout(closing.current)
    }
  }, [])

  const shouldTick = (isMenuBar || open) && hasRows && !hidden
  useEffect(() => {
    if (!shouldTick) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [shouldTick])

  const seen = useRef(bump)
  useEffect(() => {
    if (bump === seen.current) return
    seen.current = bump
    setBouncing(true)
    const timer = setTimeout(() => setBouncing(false), 520)
    return () => clearTimeout(timer)
  }, [bump])

  useLayoutEffect(() => {
    if (!bodyMounted) return
    const el = body.current
    if (!el) return
    const measure = () => setBodyHeight(el.scrollHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [bodyMounted])

  if (!place) return null
  if (place.menuBar) return <MenuBarPanel state={state} now={now} hidden={hidden} />
  const zh = state?.zh ?? false
  const rows = state?.rows ?? []
  const active = rows.length > 0
  if (!place.notch && !active) return null

  const enter = () => {
    clearTimeout(closing.current)
    bridge.setInteractive(true)
    setOpen(true)
  }
  const leave = () => {
    bridge.setInteractive(false)
    closing.current = window.setTimeout(() => setOpen(false), 120)
  }

  const band = place.notch ? place.barHeight : 30
  const restWidth = place.notch ? place.notchWidth + (active ? 2 * WING : 0) : 120
  const width = open ? OPEN_WIDTH : restWidth
  const height = open ? band + bodyHeight : band
  const top = rows[0]
  const compact = !open && place.notch
  const animate = open && !hidden

  return (
    <div className="flex h-full w-full justify-center" style={{ paddingTop: place.notch ? 0 : place.barHeight + 6 }}>
      <div
        onMouseEnter={enter}
        onMouseLeave={leave}
        className={cn(
          'island relative overflow-hidden bg-black text-white shadow-[0_10px_30px_rgb(0_0_0/0.35)]',
          !open && !active && 'shadow-none',
          bouncing && 'island-bounce',
        )}
        style={{
          width,
          height,
          borderRadius: place.notch ? `0 0 ${open ? 22 : band / 2}px ${open ? 22 : band / 2}px` : open ? 20 : 15,
        }}
      >
        <div className={cn('flex items-center justify-between', !compact && 'px-3')} style={{ height: band }}>
          {active && top ? (
            <>
              <span
                className={cn('flex items-center', compact ? 'justify-center' : 'gap-2')}
                style={compact ? { width: WING } : undefined}
              >
                <StageIcon stage={top.stage} animate={animate} className={compact ? 'size-3.5' : undefined} />
                {!compact && <span className="text-[12.5px] font-semibold">Aries</span>}
                {open && <RestRight state={state!} />}
              </span>
              {open ? (
                <OpenAries zh={zh} />
              ) : compact ? (
                <span className="flex items-center justify-center" style={{ width: WING }}>
                  <RestRight state={state!} />
                </span>
              ) : (
                <RestRight state={state!} />
              )}
            </>
          ) : open ? (
            <>
              <span className="flex items-center gap-2">
                <IslandMark className="size-4" />
                <span className="text-[12.5px] font-semibold">Aries</span>
              </span>
              <OpenAries zh={zh} />
            </>
          ) : null}
        </div>
        {open && (
          <div ref={body} className="island-in flex flex-col px-2 pb-2.5">
            {active ? (
              rows.map((row) => <Row key={row.id} row={row} zh={zh} now={now} animate={animate} />)
            ) : (
              <Quiet zh={zh} />
            )}
            <Usage usage={state?.usage ?? []} zh={zh} />
          </div>
        )}
      </div>
    </div>
  )
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <Island />
  </StrictMode>,
)
