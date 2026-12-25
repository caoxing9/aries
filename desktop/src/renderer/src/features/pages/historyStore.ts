import { useEffect, useMemo } from 'react'
import { create } from 'zustand'
import { type Agent, agentsOf, type Workspace, workspaceOf } from '@aries/core/model'
import { client, onServiceEvent, openAgent, showPage, upsertAgent, useApp } from '@/store/app'

export type HistoryGroup = 'time' | 'project'

interface HistoryState {
  agents: Agent[] | null
  workspaces: Record<string, Workspace>
  error?: string
  loading: boolean
  group: HistoryGroup
}

const lastAt = (a: Agent): string => a.lastUserMessageAt || a.updatedAt

export const useHistory = create<HistoryState>(() => ({
  agents: null,
  workspaces: {},
  loading: false,
  group: 'time',
}))

export async function loadHistory(): Promise<void> {
  useHistory.setState({ loading: true })
  try {
    const payload = await client.request('fetch_agent_history_request', {
      filter: { includeArchived: true },
      sort: [{ key: 'updated_at', direction: 'desc' }],
      page: { limit: 500 },
    })
    const agents = agentsOf(payload)
      .filter((a) => !a.parentId)
      .sort((a, b) => lastAt(b).localeCompare(lastAt(a)))
    const raw = (payload as { workspaces?: unknown[] } | null)?.workspaces
    const workspaces: Record<string, Workspace> = {}
    for (const w of Array.isArray(raw) ? raw : []) {
      const ws = workspaceOf(w)
      if (ws) workspaces[ws.id] = ws
    }
    useHistory.setState({ agents, workspaces, loading: false, error: undefined })
  } catch (error) {
    useHistory.setState({ loading: false, error: (error as Error).message })
  }
}

let reload: ReturnType<typeof setTimeout> | undefined
onServiceEvent('agent_update', () => {
  const view = useApp.getState().view
  if (view.kind !== 'page' || view.page !== 'history') return
  clearTimeout(reload)
  reload = setTimeout(() => void loadHistory(), 600)
})

export function useArchivedAgents(enabled: boolean): Agent[] {
  const agents = useHistory((s) => s.agents)
  useEffect(() => {
    if (enabled) void loadHistory()
  }, [enabled])
  return useMemo(() => (agents ?? []).filter((a) => a.archived), [agents])
}

export function openFromHistory(agent: Agent): void {
  if (!agent.archived) {
    if (!useApp.getState().agents[agent.id]) upsertAgent(agent)
    openAgent(agent.id)
    return
  }
  upsertAgent(agent)
  showPage('history', { agent: agent.id })
}
