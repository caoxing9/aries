// History: every conversation, archived ones included, newest first and
// searchable; opening an archived one restores it (with its workspace).

import { ArchiveRestore, Download, History as HistoryIcon, RotateCw } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { create } from 'zustand'
import { Button } from '@/components/ui/button'
import { type Agent, agentsOf, folderName } from '@/lib/model'
import { registerCommands, registerPage } from '@/lib/registry'
import { cn } from '@/lib/utils'
import { client, failed, onServiceEvent, openAgent, showPage, upsertAgent, useApp } from '@/store/app'
import { StatusDot } from '../StatusDot'
import { rank } from './match'
import { dateGroup } from './records'
import { Badge, Empty, ErrorLine, Keys, Loading, Page, SearchField, useListNav } from '@/components/blocks'

interface HistoryState {
  agents: Agent[] | null
  error?: string
  loading: boolean
}

/** When it was last spoken to (else changed): what the list is ordered and grouped by. */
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
      failed('Could not restore the conversation')(error)
      return
    }
    useHistory.setState((s) => ({ agents: s.agents?.map((a) => (a.id === agent.id ? { ...a, archived: false } : a)) ?? null }))
  }
  const known = useApp.getState().agents[agent.id]
  if (!known) upsertAgent({ ...agent, archived: false })
  openAgent(agent.id)
}

/** A time today or yesterday; a day before that. */
function shortWhen(iso: string): string {
  const at = new Date(iso)
  if (!Number.isFinite(at.getTime())) return ''
  return Date.now() - at.getTime() < 36 * 3_600_000
    ? at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : at.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

function providerName(id: string): string {
  const provider = useApp.getState().providers.find((p) => p.id === id)
  return provider?.label ?? (id ? id.charAt(0).toUpperCase() + id.slice(1) : 'Agent')
}

function status(a: Agent): string {
  if (a.archived) return ''
  if (a.pending.length) return 'needs_input'
  if (a.status === 'running' || a.status === 'initializing') return 'running'
  return a.status === 'error' ? 'failed' : ''
}

function HistoryPage() {
  const { agents, error, loading } = useHistory()
  const workspaces = useApp((s) => s.workspaces)
  const [query, setQuery] = useState('')
  const [onlyArchived, setOnlyArchived] = useState(false)

  useEffect(() => {
    void loadHistory()
  }, [])

  const shown = useMemo(() => {
    const list = (agents ?? []).filter((a) => !onlyArchived || a.archived)
    return rank(list, query, (a) => {
      const w = a.workspaceId ? workspaces[a.workspaceId] : undefined
      return [a.title, w?.projectName || folderName(a.cwd), w?.name, w?.branch, a.provider]
    })
  }, [agents, query, onlyArchived, workspaces])

  const pick = useCallback((a: Agent) => void openFromHistory(a), [])
  const { active, setActive, onKeyDown, listRef } = useListNav(shown, pick)

  // By when, while not searching (a search is ordered by how well each matches).
  const groups = useMemo(() => {
    if (query.trim()) return [{ title: '', items: shown }]
    const out: { title: string; items: Agent[] }[] = []
    for (const a of shown) {
      const title = dateGroup(lastAt(a))
      const last = out[out.length - 1]
      if (last?.title === title) last.items.push(a)
      else out.push({ title, items: [a] })
    }
    return out
  }, [shown, query])

  const archivedCount = agents?.filter((a) => a.archived).length ?? 0

  return (
    <Page
      title="History"
      about="Every conversation, archived ones too. Opening an archived one brings it back."
      actions={
        <>
          <Button size="sm" variant="outline" onClick={() => showPage('import')}>
            <Download />
            Import sessions
          </Button>
          <Button variant="ghost" size="icon" title="Refresh" className="text-muted-foreground" onClick={() => void loadHistory()}>
            <RotateCw className={cn(loading && agents && 'animate-spin')} />
          </Button>
        </>
      }
    >
      <div className="mb-4 flex items-center gap-2">
        <SearchField
          autoFocus
          value={query}
          onChange={(q) => {
            setQuery(q)
            setActive(0)
          }}
          onKeyDown={onKeyDown}
          placeholder="Search conversations, workspaces, branches and projects"
          className="flex-1"
        />
        <Button
          size="sm"
          variant={onlyArchived ? 'secondary' : 'ghost'}
          className={cn('h-8', !onlyArchived && 'text-muted-foreground')}
          aria-pressed={onlyArchived}
          onClick={() => setOnlyArchived(!onlyArchived)}
        >
          Archived{archivedCount > 0 && <span className="text-muted-foreground tabular-nums">{archivedCount}</span>}
        </Button>
      </div>

      {error && !agents && <ErrorLine message={`Could not load the history: ${error}`} onRetry={() => void loadHistory()} />}
      {!agents && !error && <Loading rows={5} />}
      {agents && agents.length === 0 && (
        <Empty icon={<HistoryIcon />} title="No conversations yet">
          Conversations show here, archived ones too.
          <div className="mt-3">
            <Button size="sm" variant="outline" onClick={() => showPage('import')}>
              <Download />
              Import from Claude Code or Codex
            </Button>
          </div>
        </Empty>
      )}
      {agents && agents.length > 0 && shown.length === 0 && (
        <Empty title={query.trim() ? `Nothing matches “${query.trim()}”` : 'No archived conversations'} />
      )}

      <div ref={listRef} role="listbox" aria-label="Conversations">
        {groups.map((g) => (
          <div key={g.title || 'found'} className="mb-3">
            {g.title && <div className="px-3 pb-1 text-[11.5px] font-medium text-muted-foreground">{g.title}</div>}
            {g.items.map((a) => {
              const index = shown.indexOf(a)
              const w = a.workspaceId ? workspaces[a.workspaceId] : undefined
              return (
                <div key={a.id} data-index={index}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={index === active}
                    onClick={() => pick(a)}
                    onMouseMove={() => setActive(index)}
                    className={cn(
                      'group flex h-12 w-full items-center gap-3 rounded-lg px-3 text-left outline-none',
                      index === active ? 'bg-accent' : 'hover:bg-accent/60',
                    )}
                  >
                    <StatusDot status={status(a)} />
                    <span className="min-w-0 flex-1">
                      <span className={cn('block truncate text-[13px]', a.archived ? 'text-foreground/75' : 'text-foreground')}>{a.title}</span>
                      <span className="block truncate text-[11.5px] text-muted-foreground">
                        {providerName(a.provider)} · {w?.projectName || folderName(a.cwd)}
                        {w?.branch ? ` · ${w.branch}` : ''} · {shortWhen(lastAt(a))}
                      </span>
                    </span>
                    {a.archived &&
                      (index === active ? (
                        <span className="flex shrink-0 items-center gap-1.5 text-[12px] text-muted-foreground">
                          <ArchiveRestore className="size-3.5" />
                          Restore <Keys keys="↵" />
                        </span>
                      ) : (
                        <Badge>Archived</Badge>
                      ))}
                    {!a.archived && index === active && <Keys keys="↵" className="shrink-0" />}
                  </button>
                </div>
              )
            })}
          </div>
        ))}
      </div>
    </Page>
  )
}

registerPage({ id: 'history', label: 'History', icon: <HistoryIcon />, component: HistoryPage, sidebarOrder: 20 })
registerCommands([
  { id: 'page.history', label: 'History', group: 'Go to', keywords: ['sessions', 'archive', 'archived', 'restore'], run: () => showPage('history') },
])
