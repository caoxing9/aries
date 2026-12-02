// History: every conversation, archived ones included, newest first and
// searchable; opening an archived one restores it (with its workspace).

import { History as HistoryIcon } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { create } from 'zustand'
import { t } from '@/i18n'
import { type Agent, agentsOf, folderName } from '@aries/core/model'
import { registerCommands, registerPage } from '@/lib/registry'
import { cn } from '@/lib/utils'
import { client, failed, onServiceEvent, openAgent, showPage, upsertAgent, useApp } from '@/store/app'
import { rank } from './match'
import { Input, Keys, Spinner, useListNav } from '@/components/blocks'
import { ToneBadge } from './frame'

interface HistoryState {
  agents: Agent[] | null
  error?: string
  loading: boolean
}

/** When it was last spoken to (else changed): what the list is ordered by. */
const lastAt = (a: Agent): string => a.lastUserMessageAt || a.updatedAt

const useHistory = create<HistoryState>(() => ({ agents: null, loading: false }))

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
    useHistory.setState({ agents, loading: false, error: undefined })
  } catch (error) {
    useHistory.setState({ loading: false, error: (error as Error).message })
  }
}

// A conversation archived or restored elsewhere: the list follows, once things settle.
let reload: ReturnType<typeof setTimeout> | undefined
onServiceEvent('agent_update', () => {
  const view = useApp.getState().view
  if (view.kind !== 'page' || view.page !== 'history') return
  clearTimeout(reload)
  reload = setTimeout(() => void loadHistory(), 600)
})

/** Opens a conversation from History: an archived one comes back first. */
export async function openFromHistory(agent: Agent): Promise<void> {
  if (agent.archived) {
    try {
      await client.request('refresh_agent_request', { agentId: agent.id, restore: true })
    } catch (error) {
      failed(t('Could not restore the conversation'))(error)
      return
    }
    useHistory.setState((s) => ({
      agents: s.agents?.map((a) => (a.id === agent.id ? { ...a, archived: false } : a)) ?? null,
    }))
  }
  const known = useApp.getState().agents[agent.id]
  if (!known) upsertAgent({ ...agent, archived: false })
  openAgent(agent.id)
}

function providerName(id: string): string {
  const provider = useApp.getState().providers.find((p) => p.id === id)
  return provider?.label ?? (id ? id.charAt(0).toUpperCase() + id.slice(1) : 'Agent')
}

/** The dot of how it stands: idle (archived too) grey, working, waiting on you, failed. */
function Dot({ agent }: { agent: Agent }) {
  const tone = agent.archived
    ? 'bg-muted-foreground/40'
    : agent.pending.length
      ? 'bg-warning'
      : agent.status === 'running' || agent.status === 'initializing'
        ? 'bg-primary pulse-dot'
        : agent.status === 'error'
          ? 'bg-destructive'
          : 'bg-muted-foreground/40'
  return <span className={cn('size-2 shrink-0 rounded-full', tone)} />
}

function HistoryPage() {
  const { agents, error } = useHistory()
  const workspaces = useApp((s) => s.workspaces)
  const [query, setQuery] = useState('')

  useEffect(() => {
    void loadHistory()
  }, [])

  const shown = useMemo(
    () =>
      rank(agents ?? [], query, (a) => {
        const w = a.workspaceId ? workspaces[a.workspaceId] : undefined
        return [a.title, w?.projectName || folderName(a.cwd), w?.name, w?.branch, a.provider]
      }),
    [agents, query, workspaces],
  )

  const pick = useCallback((a: Agent) => void openFromHistory(a), [])
  const { active, setActive, onKeyDown, listRef } = useListNav(shown, pick)

  return (
    <div className="flex h-full flex-col">
      <div className="drag h-10 shrink-0" />
      <div className="mx-auto flex w-full max-w-[820px] flex-col gap-4 px-6 pt-4 pb-4">
        <h1 className="text-[22px] leading-tight font-semibold">{t('History')}</h1>
        <Input
          autoFocus
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setActive(0)
          }}
          onKeyDown={onKeyDown}
          placeholder={t('Search agents, workspaces, branches and projects')}
          className="h-9 text-[14px]"
        />
      </div>
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto pb-8">
        {error && !agents && <p className="p-8 text-center text-[14px] text-destructive">{error}</p>}
        {!agents && !error && (
          <div className="flex justify-center p-8">
            <Spinner />
          </div>
        )}
        {agents && shown.length === 0 && (
          <p className="p-8 text-center text-[14px] text-muted-foreground">{t('No sessions yet')}</p>
        )}
        <div ref={listRef} role="listbox" aria-label={t('History')} className="mx-auto w-full max-w-[820px] px-4">
          {shown.map((a, index) => {
            const date = (lastAt(a) || '').slice(0, 10)
            return (
              <div key={a.id} data-index={index}>
                <button
                  type="button"
                  role="option"
                  aria-selected={index === active}
                  onClick={() => pick(a)}
                  onMouseMove={() => setActive(index)}
                  className={cn(
                    'flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left outline-none',
                    index === active ? 'bg-accent' : 'hover:bg-accent/60',
                  )}
                >
                  <Dot agent={a} />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate text-[14px]">{a.title}</span>
                    <span className="truncate text-[12px] text-muted-foreground">
                      {[providerName(a.provider), folderName(a.cwd), date].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                  {a.archived && <ToneBadge tone="muted">{t('Archived')}</ToneBadge>}
                  {index === active && <Keys keys="↵" className="shrink-0" />}
                </button>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

registerPage({ id: 'history', label: 'History', icon: <HistoryIcon />, component: HistoryPage, sidebarOrder: 20 })
registerCommands([
  {
    id: 'page.history',
    label: 'History',
    group: 'Go to',
    keywords: ['sessions', 'archive', 'archived', 'restore'],
    run: () => showPage('history'),
  },
])
