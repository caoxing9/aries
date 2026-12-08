// The workspace terminals the service runs: each workspace's list (live
// through `terminals_changed`), and the screens attached here. Attaching
// gives a slot, then the whole screen as it stands (a replay), then output
// as it comes; after a reconnect every screen is attached again.

import { create } from 'zustand'
import type { Workspace } from '@aries/core/model'
import { tf } from '@/i18n'
import { client, notify, onConnected, onServiceEvent } from '@/store/app'
import { isTerminalFrame, TerminalFrames } from './frames'

type Json = Record<string, unknown>

export const TERMINAL_PANEL = 'terminal'

export interface TerminalInfo {
  id: string
  /** Its name, as the service gives it (`Terminal`); the tab shows the shell's title once it has one. */
  label: string
  title?: string
}

interface Terminals {
  /** By workspace directory, in the order they were opened; absent until loaded. */
  lists: Record<string, TerminalInfo[] | undefined>
  /** The tab shown, by workspace directory. */
  active: Record<string, string | undefined>
  /** A terminal being opened, by workspace directory. */
  creating: Record<string, boolean>
  errors: Record<string, string | undefined>
  /** The keyboard asked for (⌘J, ⌃`): the terminal shown next takes it, even from the composer. */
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

/** Workspaces whose lists are followed, by directory: their ids. */
const watched = new Map<string, string>()

/** Merges the service's list into ours: known ones keep their place and name. */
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
      // Named by the service's name ("Terminal"), the shell's title once it gives one.
      next.push({ id, label: typeof t.name === 'string' && t.name ? t.name : 'Terminal', title })
    }
    let active = s.active[cwd]
    if (!active || !ids.has(active)) {
      // The neighbour of the one that went, else the last.
      const gone = previous.findIndex((t) => t.id === active)
      active = next[Math.min(Math.max(gone, 0), next.length - 1)]?.id ?? next[next.length - 1]?.id
    }
    return { lists: { ...s.lists, [cwd]: next }, active: { ...s.active, [cwd]: active } }
  })
}

/** Follows a workspace's terminals while its panel is open. */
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
    // The list comes with `terminals_changed`; it may come after the reply.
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
  // Gone from the tabs at once; the service's list follows.
  setList(
    cwd,
    (get().lists[cwd] ?? []).filter((t) => t.id !== id).map((t) => ({ id: t.id, title: t.title })),
  )
  client.request('kill_terminal_request', { terminalId: id }).catch(() => {})
}

/** The terminal shown next takes the keyboard (or, `false`, no longer will). */
export function askTerminalFocus(asked = true): void {
  set({ focusAsked: asked })
}

export function showTerminal(cwd: string, id: string): void {
  set((s) => ({ active: { ...s.active, [cwd]: id } }))
}

// ---------------------------------------------------------------------------
// Screens

/** Where an attached terminal's output goes: its xterm. */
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
    // The replay is the next frame: the slot is known before it comes.
    if (typeof p.slot === 'number' && screens.has(id)) frames.attach(p.slot, id)
  } catch {
    // Ended meanwhile: its tab goes with the list.
  }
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

/** The size this screen shows; the shell is told (`claim`: this one wins). */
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
