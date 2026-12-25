import { create } from 'zustand'
import type { Workspace } from '@aries/core/model'
import { tf } from '@/i18n'
import { client, notify, onConnected, onServiceEvent } from '@/store/app'
import { isTerminalFrame, TerminalFrames } from './frames'

type Json = Record<string, unknown>

export const TERMINAL_PANEL = 'terminal'

export interface TerminalInfo {
  id: string
  label: string
  title?: string
}

interface Terminals {
  lists: Record<string, TerminalInfo[] | undefined>
  active: Record<string, string | undefined>
  creating: Record<string, boolean>
  errors: Record<string, string | undefined>
  focusAsked: boolean
}

export const useTerminals = create<Terminals>(() => ({
  lists: {},
  active: {},
  creating: {},
  errors: {},
  focusAsked: false,
}))

const set = useTerminals.setState
const get = useTerminals.getState

const watched = new Map<string, string>()

function setList(cwd: string, raw: unknown): void {
  const incoming = (Array.isArray(raw) ? raw : []).map((t) => t as Json).filter((t) => typeof t.id === 'string')
  set((s) => {
    const previous = s.lists[cwd] ?? []
    const ids = new Set(incoming.map((t) => t.id as string))
    const kept = previous.filter((t) => ids.has(t.id)).map((t) => ({ ...t }))
    const next = [...kept]
    for (const t of incoming) {
      const id = t.id as string
      const title = typeof t.title === 'string' && t.title ? t.title : undefined
      const known = next.find((k) => k.id === id)
      if (known) {
        known.title = title
        continue
      }
      next.push({ id, label: typeof t.name === 'string' && t.name ? t.name : 'Terminal', title })
    }
    let active = s.active[cwd]
    if (!active || !ids.has(active)) {
      const gone = previous.findIndex((t) => t.id === active)
      active = next[Math.min(Math.max(gone, 0), next.length - 1)]?.id ?? next[next.length - 1]?.id
    }
    return { lists: { ...s.lists, [cwd]: next }, active: { ...s.active, [cwd]: active } }
  })
}

export function watchTerminals(workspace: Workspace): () => void {
  watched.set(workspace.directory, workspace.id)
  void loadList(workspace.directory, workspace.id)
  return () => {
    watched.delete(workspace.directory)
  }
}

async function loadList(cwd: string, workspaceId: string): Promise<void> {
  try {
    const p = await client.request('subscribe_terminals_request', { cwd, workspaceId })
    set((s) => ({ errors: { ...s.errors, [cwd]: undefined } }))
    setList(cwd, p.terminals)
  } catch (error) {
    set((s) => ({
      errors: { ...s.errors, [cwd]: (error as Error).message },
      lists: { ...s.lists, [cwd]: s.lists[cwd] ?? [] },
    }))
  }
}

export async function createTerminal(workspace: Workspace): Promise<void> {
  const cwd = workspace.directory
  if (get().creating[cwd]) return
  set((s) => ({ creating: { ...s.creating, [cwd]: true } }))
  try {
    const p = await client.request('create_terminal_request', { cwd, workspaceId: workspace.id })
    const id = (p.terminal as Json | undefined)?.id
    if (typeof id === 'string') {
      if (!get().lists[cwd]?.some((t) => t.id === id))
        setList(cwd, [...(get().lists[cwd] ?? []).map((t) => ({ id: t.id })), { id }])
      set((s) => ({ active: { ...s.active, [cwd]: id } }))
    }
  } catch (error) {
    notify(tf('Could not open a terminal: {}', (error as Error).message), 'error')
  } finally {
    set((s) => ({ creating: { ...s.creating, [cwd]: false } }))
  }
}

export function killTerminal(cwd: string, id: string): void {
  setList(
    cwd,
    (get().lists[cwd] ?? []).filter((t) => t.id !== id).map((t) => ({ id: t.id, title: t.title })),
  )
  client.request('kill_terminal_request', { terminalId: id }).catch(() => {})
}

export function askTerminalFocus(asked = true): void {
  set({ focusAsked: asked })
}

export function showTerminal(cwd: string, id: string): void {
  set((s) => ({ active: { ...s.active, [cwd]: id } }))
}

export interface Screen {
  write(data: string, reset: boolean): void
}

interface PendingWrite {
  screen: Screen
  chunks: string[]
  chars: number
  reset: boolean
  active: boolean
  overflowed: boolean
  resyncing: boolean
}

const MAX_PAUSED_CHARS = 512_000

export class TerminalWriteBatcher {
  private buffers = new Map<string, PendingWrite>()
  private frameId: number | null = null

  constructor(
    private readonly scheduleFrame: (cb: () => void) => number = (cb) =>
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame(cb) : Number(setTimeout(cb, 16)),
    private readonly cancelFrame: (id: number) => void = (id) =>
      typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame(id) : clearTimeout(id),
    private readonly isDocumentHidden: () => boolean = () => typeof document !== 'undefined' && document.hidden,
    private readonly maxPausedChars = MAX_PAUSED_CHARS,
    private readonly onOverflowResync: (id: string) => void = () => {},
  ) {}

  attach(id: string, screen: Screen, active = true): void {
    this.buffers.set(id, {
      screen,
      chunks: [],
      chars: 0,
      reset: false,
      active,
      overflowed: false,
      resyncing: false,
    })
  }

  detach(id: string, screen?: Screen): boolean {
    const existing = this.buffers.get(id)
    if (!existing || (screen && existing.screen !== screen)) return false
    this.buffers.delete(id)
    if (this.buffers.size === 0 && this.frameId !== null) {
      this.cancelFrame(this.frameId)
      this.frameId = null
    }
    return true
  }

  has(id: string): boolean {
    return this.buffers.has(id)
  }

  isOverflowed(id: string): boolean {
    return this.buffers.get(id)?.overflowed ?? false
  }

  keys(): IterableIterator<string> {
    return this.buffers.keys()
  }

  size(): number {
    return this.buffers.size
  }

  resyncFailed(id: string): void {
    const buf = this.buffers.get(id)
    if (buf) buf.resyncing = false
  }

  setActive(id: string, active: boolean): void {
    const buf = this.buffers.get(id)
    if (!buf || buf.active === active) return
    buf.active = active
    if (!active || this.isDocumentHidden()) return
    if (buf.overflowed) {
      this.triggerResync(id, buf)
      return
    }
    if (buf.reset || buf.chunks.length > 0) this.schedule()
  }

  enqueue(id: string, data: string, reset: boolean): void {
    const buf = this.buffers.get(id)
    if (!buf) return
    const paused = !buf.active || this.isDocumentHidden()
    if (reset) {
      buf.chunks = []
      buf.chars = 0
      buf.reset = true
      buf.overflowed = false
      buf.resyncing = false
    } else if (buf.overflowed) {
      return
    }
    if (data) {
      if (paused && buf.chars + data.length > this.maxPausedChars) {
        buf.chunks = []
        buf.chars = 0
        buf.reset = false
        buf.overflowed = true
        buf.resyncing = false
        return
      }
      buf.chunks.push(data)
      buf.chars += data.length
    }
    if (!paused) this.schedule()
  }

  onVisible(): void {
    if (this.isDocumentHidden()) return
    let needsFlush = false
    for (const [id, buf] of this.buffers) {
      if (!buf.active) continue
      if (buf.overflowed) {
        this.triggerResync(id, buf)
      } else if (buf.reset || buf.chunks.length > 0) {
        needsFlush = true
      }
    }
    if (needsFlush) this.schedule()
  }

  flush(): void {
    this.frameId = null
    if (this.isDocumentHidden()) return
    for (const buf of this.buffers.values()) {
      if (!buf.active || buf.overflowed || (!buf.reset && buf.chunks.length === 0)) continue
      const data = buf.chunks.length === 1 ? buf.chunks[0] : buf.chunks.join('')
      const reset = buf.reset
      buf.chunks = []
      buf.chars = 0
      buf.reset = false
      buf.screen.write(data, reset)
    }
  }

  private triggerResync(id: string, buf: PendingWrite): void {
    if (buf.resyncing) return
    buf.resyncing = true
    this.onOverflowResync(id)
  }

  private schedule(): void {
    if (this.frameId !== null) return
    this.frameId = this.scheduleFrame(() => this.flush())
  }
}

const frames = new TerminalFrames()
const batcher = new TerminalWriteBatcher(undefined, undefined, undefined, MAX_PAUSED_CHARS, (id) => {
  void subscribe(id)
})
let visibilityBound = false

function onTerminalVisibility(): void {
  batcher.onVisible()
}

async function subscribe(id: string): Promise<void> {
  try {
    const p = await client.request('subscribe_terminal_request', {
      terminalId: id,
      restore: { mode: 'full-snapshot', scrollbackLines: 2000 },
    })
    if (typeof p.slot === 'number' && batcher.has(id)) {
      frames.attach(p.slot, id)
    } else {
      batcher.resyncFailed(id)
    }
  } catch {
    batcher.resyncFailed(id)
  }
}

export function attachScreen(id: string, screen: Screen, active = true): () => void {
  batcher.attach(id, screen, active)
  if (!visibilityBound && typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onTerminalVisibility)
    visibilityBound = true
  }
  void subscribe(id)
  return () => {
    if (!batcher.detach(id, screen)) return
    frames.detach(id)
    client.send('unsubscribe_terminal_request', { terminalId: id })
    if (batcher.size() === 0 && visibilityBound && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onTerminalVisibility)
      visibilityBound = false
    }
  }
}

export function setScreenActive(id: string, active: boolean): void {
  batcher.setActive(id, active)
}

export function sendInput(id: string, data: string): void {
  client.send('terminal_input', { terminalId: id, message: { type: 'input', data } })
}

export function sendResize(id: string, cols: number, rows: number): void {
  client.send('terminal_input', { terminalId: id, message: { type: 'resize', rows, cols, intent: 'claim' } })
}

client.onBinary((bytes) => {
  if (!isTerminalFrame(bytes)) return
  const chunk = frames.decode(bytes)
  if (chunk) batcher.enqueue(chunk.terminalId, chunk.data, chunk.reset)
})

onServiceEvent('terminals_changed', (p) => {
  if (typeof p.cwd === 'string' && (watched.has(p.cwd) || get().lists[p.cwd])) setList(p.cwd, p.terminals)
})

onConnected(() => {
  frames.clear()
  for (const [cwd, workspaceId] of watched) void loadList(cwd, workspaceId)
  for (const id of batcher.keys()) void subscribe(id)
})
