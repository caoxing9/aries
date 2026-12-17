// History: every conversation, archived ones included, newest first and
// searchable; opening an archived one restores it (with its workspace), and
// those no longer wanted are deleted for good, one or many at a time.

import { History as HistoryIcon, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { create } from 'zustand'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Button } from '@/components/ui/button'
import { plural, t, tf } from '@/i18n'
import { type Agent, agentsOf, folderName } from '@aries/core/model'
import { registerCommands, registerPage } from '@/lib/registry'
import { cn } from '@/lib/utils'
import { client, failed, notify, onServiceEvent, openAgent, showPage, upsertAgent, useApp } from '@/store/app'
import { rank } from './match'
import { Input, Keys, Segmented, Spinner, useListNav } from '@/components/blocks'
import { ToneBadge } from './frame'
import { Tick, usePicked } from './pick'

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

/**
 * The archived conversations, for the searches that reach into them: loaded
 * (and refreshed) whenever `enabled` turns on, and kept by the History list.
 */
export function useArchivedAgents(enabled: boolean): Agent[] {
  const agents = useHistory((s) => s.agents)
  useEffect(() => {
    if (enabled) void loadHistory()
  }, [enabled])
  return useMemo(() => (agents ?? []).filter((a) => a.archived), [agents])
}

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

/**
 * Deletes archived conversations: Aries's own record of each, for good. What
 * their CLIs keep of them is theirs, and can be imported again.
 */
async function deleteArchived(agents: Agent[]): Promise<boolean> {
  const ids = agents.map((a) => a.id)
  try {
    await client.request('delete_agents_request', { agentIds: ids }, 60_000)
  } catch (error) {
    failed(t('Could not delete'))(error)
    // One of them restored meanwhile, say: the list shows which.
    void loadHistory()
    return false
  }
  useHistory.setState((s) => ({ agents: s.agents?.filter((a) => !ids.includes(a.id)) ?? null }))
  notify(plural(ids.length, 'Deleted 1 conversation', 'Deleted {} conversations'))
  return true
}

function providerName(id: string): string {
  const provider = useApp.getState().providers.find((p) => p.id === id)
  return provider?.label ?? (id ? id.charAt(0).toUpperCase() + id.slice(1) : 'Agent')
}

/** The dot of how it stands: idle (archived too) grey, working, waiting on you, failed; a grey ring waits for the usage limit to lift. */
function Dot({ agent }: { agent: Agent }) {
  if (!agent.archived && agent.continueAt && !agent.pending.length) {
    return (
      <span data-status="waiting" className="size-2 shrink-0 rounded-full border-[1.5px] border-muted-foreground" />
    )
  }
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
  const [only, setOnly] = useState<'all' | 'archived'>('all')
  // What is asked about stays written in the dialog while it closes.
  const [asking, setAsking] = useState<{ open: boolean; agents: Agent[] }>({ open: false, agents: [] })

  useEffect(() => {
    void loadHistory()
  }, [])

  const shown = useMemo(
    () =>
      rank(only === 'archived' ? (agents ?? []).filter((a) => a.archived) : (agents ?? []), query, (a) => {
        const w = a.workspaceId ? workspaces[a.workspaceId] : undefined
        return [a.title, w?.projectName || folderName(a.cwd), w?.name, w?.branch, a.provider]
      }),
    [agents, query, workspaces, only],
  )

  const pick = useCallback((a: Agent) => void openFromHistory(a), [])
  const { active, setActive, onKeyDown, listRef } = useListNav(shown, pick)

  const ids = useMemo(() => shown.map((a) => a.id), [shown])
  const { picked, tick, tickOne, state, clear } = usePicked(ids)
  const chosen = only === 'archived' ? shown.filter((a) => picked.has(a.id)) : []
  const ask = (which: Agent[]) => setAsking({ open: true, agents: which })

  return (
    <div className="flex h-full flex-col">
      <div className="drag h-10 shrink-0" />
      <div className="mx-auto flex w-full max-w-[820px] flex-col gap-4 px-6 pt-4 pb-4">
        <div className="flex items-center justify-between gap-4">
          <h1 className="text-[22px] leading-tight font-semibold">{t('History')}</h1>
          <Segmented
            value={only}
            options={[
              { id: 'all', label: t('All') },
              { id: 'archived', label: t('Archived') },
            ]}
            onChange={(next) => {
              setOnly(next)
              setActive(0)
              clear()
            }}
          />
        </div>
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
        {only === 'archived' && shown.length > 0 && (
          <div className="-mb-2 flex h-8 items-center gap-3 px-1" data-testid="history-bar">
            <Tick on={state(ids)} onChange={(on) => tick(ids, on)} label={t('Select all')} />
            <span className="text-[12.5px] text-muted-foreground">
              {chosen.length
                ? plural(chosen.length, '1 conversation selected', '{} conversations selected')
                : plural(shown.length, '1 conversation', '{} conversations')}
            </span>
            <div className="flex-1" />
            {chosen.length > 0 && (
              <Button variant="destructive" size="sm" onClick={() => ask(chosen)}>
                <Trash2 />
                {t('Delete permanently')}
              </Button>
            )}
          </div>
        )}
      </div>
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto pb-8">
        {error && !agents && <p className="p-8 text-center text-[14px] text-destructive">{error}</p>}
        {!agents && !error && (
          <div className="flex justify-center p-8">
            <Spinner />
          </div>
        )}
        {agents && shown.length === 0 && (
          <p className="p-8 text-center text-[14px] text-muted-foreground">
            {only === 'archived' && !query.trim() ? t('No archived conversations') : t('No sessions yet')}
          </p>
        )}
        <div ref={listRef} role="listbox" aria-label={t('History')} className="mx-auto w-full max-w-[820px] px-4">
          {shown.map((a, index) => {
            const date = (lastAt(a) || '').slice(0, 10)
            return (
              <div
                key={a.id}
                data-index={index}
                data-testid="history-row"
                onMouseMove={() => setActive(index)}
                className={cn(
                  'group flex items-center rounded-lg',
                  index === active ? 'bg-accent' : 'hover:bg-accent/60',
                )}
              >
                {only === 'archived' && (
                  <span className="flex shrink-0 pl-3">
                    <Tick on={picked.has(a.id)} onChange={(on, range) => tickOne(a.id, on, range)} label={a.title} />
                  </span>
                )}
                <button
                  type="button"
                  role="option"
                  aria-selected={index === active}
                  onClick={() => pick(a)}
                  className="flex min-w-0 flex-1 items-center gap-3 px-3 py-2 text-left outline-none"
                >
                  <Dot agent={a} />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate text-[14px]">{a.title}</span>
                    <span className="truncate text-[12px] text-muted-foreground">
                      {[providerName(a.provider), folderName(a.cwd), date].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                  {a.archived && only === 'all' && <ToneBadge tone="muted">{t('Archived')}</ToneBadge>}
                  {index === active && <Keys keys="↵" className="shrink-0" />}
                </button>
                {a.archived && (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="mr-2 text-muted-foreground opacity-0 group-hover:opacity-100 hover:text-destructive focus-visible:opacity-100"
                    title={t('Delete permanently')}
                    aria-label={t('Delete permanently')}
                    onClick={() => ask([a])}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                )}
              </div>
            )
          })}
        </div>
      </div>
      <ConfirmDialog
        open={asking.open}
        onOpenChange={(open) => setAsking((was) => ({ ...was, open }))}
        title={
          asking.agents.length === 1
            ? tf('Delete “{}” permanently?', asking.agents[0].title)
            : tf('Delete {} conversations permanently?', asking.agents.length)
        }
        description={t(
          "Aries's own copy is deleted and cannot be brought back. Your files and the session in Claude Code's, Codex's, or Antigravity's own history are not touched: while that session is there, it can be imported again.",
        )}
        confirm={t('Delete permanently')}
        cancel={t('Cancel')}
        destructive
        onConfirm={() => void deleteArchived(asking.agents).then((done) => done && clear())}
      />
    </div>
  )
}

registerPage({ id: 'history', label: 'History', icon: <HistoryIcon />, component: HistoryPage, sidebarOrder: 20 })
registerCommands([
  {
    id: 'page.history',
    label: 'History',
    group: 'Go to',
    keywords: ['sessions', 'archive', 'archived', 'restore', 'delete'],
    run: () => showPage('history'),
  },
])
