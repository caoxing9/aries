// The conversations the lists show: of every computer paired in one list,
// or of the one in use (the computers' sheet chooses, `lib/hosts.ts`).

import { useMemo, useSyncExternalStore } from 'react'
import { type Listed, listsOf } from '@aries/core/sessions'
import type { Agent } from '@aries/core/model'
import { conversationTitle, hiddenRuns } from '@aries/core/sidebar'
import { useActive, useSessions } from '@/lib/app'
import { allShown, switchHost, useHosts } from '@/lib/hosts'

/** A conversation, and the computer it is on. */
export interface Chat {
  /** Its own among every computer's. */
  key: string
  hostId: string
  agent: Agent
}

/** The computers whose conversations are shown, by id, with their lists. */
export function useShownLists(): Record<string, Listed> {
  const all = useHosts(allShown)
  const current = useHosts((s) => s.current)
  const sessions = useSessions((s) => s.sessions)
  const active = useActive((a) => a.session)
  const read = useMemo(
    () => listsOf(all ? sessions : current !== null && active ? { [current]: active } : {}),
    [all, sessions, current, active],
  )
  return useSyncExternalStore(read.subscribe, read.get, read.get)
}

/** Each computer's name, when conversations of several are shown; none with one: nothing to tell apart. */
export function useComputerNames(): Record<string, string> {
  const all = useHosts(allShown)
  const hosts = useHosts((s) => s.hosts)
  return useMemo(() => (all ? Object.fromEntries(hosts.map((h) => [h.id, h.name])) : {}), [all, hosts])
}

/** The conversations of `listed` whose title, workspace, project or computer has `query` in it, the latest first. */
export function chatsOf(listed: Record<string, Listed>, names: Record<string, string>, query: string): Chat[] {
  const q = query.trim().toLowerCase()
  const chats: Chat[] = []
  for (const [hostId, { lists }] of Object.entries(listed)) {
    const all = Object.values(lists.agents)
    const hidden = hiddenRuns(all)
    for (const agent of all) {
      if (agent.archived || agent.parentId || hidden.has(agent.id)) continue
      if (q) {
        const w = agent.workspaceId ? lists.workspaces[agent.workspaceId] : undefined
        const words = [conversationTitle(agent), w?.name ?? '', w?.projectName ?? '', names[hostId] ?? '']
        if (!words.some((f) => f.toLowerCase().includes(q))) continue
      }
      chats.push({ key: `${hostId}/${agent.id}`, hostId, agent })
    }
  }
  const at = (c: Chat) => c.agent.updatedAt || c.agent.createdAt
  return chats.sort((a, b) => at(b).localeCompare(at(a)))
}

/** The computer a conversation is on, in use from now on: what is done before it opens. */
export function moveTo(hostId: string): void {
  if (useHosts.getState().current !== hostId) switchHost(hostId)
}
