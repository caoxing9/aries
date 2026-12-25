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

const frames = new TerminalFrames()
const screens = new Map<string, Screen>()

async function subscribe(id: string): Promise<void> {
  try {
    const p = await client.request('subscribe_terminal_request', {
      terminalId: id,
      restore: { mode: 'full-snapshot', scrollbackLines: 2000 },
    })
    if (typeof p.slot === 'number' && screens.has(id)) frames.attach(p.slot, id)
  } catch {}
}

export function attachScreen(id: string, screen: Screen): () => void {
  screens.set(id, screen)
  void subscribe(id)
  return () => {
    if (screens.get(id) !== screen) return
    screens.delete(id)
    frames.detach(id)
    client.send('unsubscribe_terminal_request', { terminalId: id })
  }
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
  if (chunk) screens.get(chunk.terminalId)?.write(chunk.data, chunk.reset)
})

onServiceEvent('terminals_changed', (p) => {
  if (typeof p.cwd === 'string' && (watched.has(p.cwd) || get().lists[p.cwd])) setList(p.cwd, p.terminals)
})

onConnected(() => {
  frames.clear()
  for (const [cwd, workspaceId] of watched) void loadList(cwd, workspaceId)
  for (const id of screens.keys()) void subscribe(id)
})
