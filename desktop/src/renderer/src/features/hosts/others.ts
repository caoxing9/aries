import { createSession, type Session, type SessionState } from '@aries/core/session'
import type { Agent } from '@aries/core/model'
import { create } from 'zustand'
import { loopback, ServiceClient } from '@/lib/client'
import { notify, useApp } from '@/store/app'
import type { HostsState } from '../../../../shared/hosts'

export interface Computer {
  id: string | null
  name: string | null
  local: boolean
  current: boolean
}

export const computerKey = (id: string | null): string => id ?? 'mac'

export function computersOf(state: HostsState | null, space: string | null): Computer[] {
  if (!state?.hosts.length) return []
  const mine =
    state.spaces.find((s) => s.id === state.current) ??
    (state.localService ? (state.spaces.find((s) => s.id === space) ?? state.spaces[0]) : undefined)
  const others = state.hosts.map((h) => ({
    id: h.id,
    name: h.name as string | null,
    local: false,
    current: h.id === state.current,
  }))
  if (!mine) return others
  const name = mine.id !== null || mine.named ? mine.name : null
  return [{ id: mine.id, name, local: true, current: mine.id === state.current }, ...others]
}

export const followedOf = (state: HostsState): Computer[] => [
  ...computersOf(state, lastSpace(state)),
  ...state.lenders.map((h) => ({ id: h.id, name: h.name, local: false, current: false })),
]

const SPACE_KEY = 'aries.last-space'

export function lastSpace(state: HostsState | null): string | null {
  try {
    if (state?.spaces.some((s) => s.id === state.current)) {
      if (state.current === null) localStorage.removeItem(SPACE_KEY)
      else localStorage.setItem(SPACE_KEY, state.current)
    }
    return localStorage.getItem(SPACE_KEY)
  } catch {
    return null
  }
}

type Lists = Pick<
  SessionState,
  'projects' | 'workspaces' | 'agents' | 'boards' | 'providers' | 'labelColors' | 'sidebarGroups'
>

const listsOf = (s: Lists): Lists => ({
  projects: s.projects,
  workspaces: s.workspaces,
  agents: s.agents,
  boards: s.boards,
  providers: s.providers,
  labelColors: s.labelColors,
  sidebarGroups: s.sidebarGroups,
})

export const useOthers = create<{ sessions: Record<string, Session> }>(() => ({ sessions: {} }))

function connect(id: string | null, initial?: Lists): Session {
  const client = new ServiceClient(
    loopback(() => window.aries.hosts.endpoint(id)),
    { stableMs: 10_000, maxRetryMs: 60_000 },
  )
  const session = createSession(
    client,
    {
      notify: (message, tone) => client.state.status === 'open' && notify(message, tone),
      watching: () => false,
    },
    initial,
  )
  session.start()
  return session
}

export function followOthers(computers: Computer[], left?: { id: string | null; lists: Lists }): void {
  const before = useOthers.getState().sessions
  const sessions: Record<string, Session> = {}
  for (const c of computers) {
    if (c.current) continue
    const key = computerKey(c.id)
    sessions[key] = before[key] ?? connect(c.id, left && left.id === c.id ? left.lists : undefined)
  }
  const gone = Object.keys(before).filter((key) => !sessions[key])
  const same = !gone.length && Object.keys(sessions).length === Object.keys(before).length
  if (same) return
  for (const key of gone) before[key].stop()
  useOthers.setState({ sessions })
}

export const ownLists = (): Lists => listsOf(useApp.getState())

export function knownLists(id: string | null): Lists | null {
  const session = useOthers.getState().sessions[computerKey(id)]
  return session ? listsOf(session.store.getState()) : null
}

export interface Opening {
  host: string | null
  workspaceId: string
  agentId?: string
}

let opening: Opening | null = null

export function openOn(host: string | null, workspaceId: string, agent?: Agent): void {
  opening = { host, workspaceId, ...(agent ? { agentId: agent.id } : {}) }
  void window.aries.hosts.switchTo(host)
}

export function takeOpening(host: string | null): Opening | null {
  const now = opening
  opening = null
  return now && now.host === host ? now : null
}
