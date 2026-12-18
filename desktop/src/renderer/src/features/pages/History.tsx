// Archive: the conversations put away, found by when they were last spoken
// to or by project, and by agent. One opens here as it is, still archived;
// a message sent to it brings it back (`sendMessage`). Those no longer wanted
// are deleted for good, one or many at a time.

import { Archive, ArchiveRestore, ChevronLeft, Clock, Folder, GitBranch, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { create } from 'zustand'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { plural, t, tf } from '@/i18n'
import { type Agent, agentsOf, folderName, providerFamily, type Workspace, workspaceOf } from '@aries/core/model'
import { registerCommands, registerPage } from '@/lib/registry'
import { ago, cn } from '@/lib/utils'
import {
  client,
  failed,
  loadTimeline,
  notify,
  onServiceEvent,
  openAgent,
  showPage,
  upsertAgent,
  useApp,
} from '@/store/app'
import { AgentView } from '../agent/AgentView'
import { ProviderMark } from '../ProviderMark'
import { rank } from './match'
import { Input, Segmented, Spinner, useListNav } from '@/components/blocks'
import { Tick, usePicked } from './pick'

type Group = 'time' | 'project'

interface HistoryState {
  agents: Agent[] | null
  /** Where each ran, archived workspaces too: their project and branch. */
  workspaces: Record<string, Workspace>
  error?: string
  loading: boolean
  group: Group
}

/** When it was last spoken to (else changed): what the list is ordered by. */
const lastAt = (a: Agent): string => a.lastUserMessageAt || a.updatedAt

const useHistory = create<HistoryState>(() => ({ agents: null, workspaces: {}, loading: false, group: 'time' }))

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
 * (and refreshed) whenever `enabled` turns on, and kept by the Archive list.
 */
export function useArchivedAgents(enabled: boolean): Agent[] {
  const agents = useHistory((s) => s.agents)
  useEffect(() => {
    if (enabled) void loadHistory()
  }, [enabled])
  return useMemo(() => (agents ?? []).filter((a) => a.archived), [agents])
}

/** Opens a conversation: an archived one on the Archive page, as it is, still archived. */
export function openFromHistory(agent: Agent): void {
  if (!agent.archived) {
    if (!useApp.getState().agents[agent.id]) upsertAgent(agent)
    openAgent(agent.id)
    return
  }
  upsertAgent(agent)
  showPage('history', { agent: agent.id })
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

/** Which of the time groups a day falls in, newest first. */
function timeGroup(iso: string, now = new Date()): string {
  const at = new Date(iso)
  if (!Number.isFinite(at.getTime())) return 'Earlier'
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const days = Math.round((day(now) - day(at)) / 86_400_000)
  if (days <= 0) return 'Today'
  if (days === 1) return 'Yesterday'
  if (days < 7) return 'Previous 7 days'
  return 'Earlier'
}

/** A row's time: "3h" today and this week, else the date. */
function when(iso: string): string {
  const s = ago(iso)
  return s === 'now' ? t('now') : s
}

/** An icon with its name on hover. */
function Tip({ label, children }: { label: string; children: React.ReactElement }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

/** An archived conversation, open as it is: a message sent to it brings it back, and it opens where it lives. */
function Viewing({ agentId }: { agentId: string }) {
  const agent = useApp((s) => s.agents[agentId])
  const providers = useApp((s) => s.providers)
  useEffect(() => {
    void loadTimeline(agentId)
  }, [agentId])
  // Brought back (a message sent): on to where it lives.
  useEffect(() => {
    if (agent && !agent.archived) openAgent(agent.id)
  }, [agent])
  if (!agent) return null
  return (
    <div className="flex h-full min-w-0 flex-col" data-testid="archive-viewing">
      <header className="drag flex h-10 shrink-0 items-center gap-2 border-b pr-3 pl-[calc(var(--titlebar-inset,0px)+0.75rem)]">
        <Tip label={t('Back')}>
          <Button
            variant="ghost"
            size="icon-sm"
            className="no-drag text-muted-foreground"
            aria-label={t('Back')}
            onClick={() => showPage('history')}
          >
            <ChevronLeft />
          </Button>
        </Tip>
        <ProviderMark family={providerFamily(agent.provider, providers)} size={15} />
        <span className="truncate text-[13.5px] font-medium">{agent.title}</span>
        <Tip label={t('Archived · a message brings it back')}>
          <span className="no-drag flex size-5 shrink-0 items-center justify-center rounded-md bg-accent text-muted-foreground">
            <Archive className="size-3.5" />
          </span>
        </Tip>
      </header>
      <div className="flex min-h-0 flex-1 flex-col">
        <AgentView key={agent.id} agent={agent} />
      </div>
    </div>
  )
}

function ArchivePage() {
  const viewing = useApp((s) => (s.view.kind === 'page' ? s.view.params?.agent : undefined))
  return viewing ? <Viewing agentId={viewing} /> : <ArchiveList />
}

function ArchiveList() {
  const { agents, workspaces: archivedWorkspaces, error, group } = useHistory()
  const workspaces = useApp((s) => s.workspaces)
  const providers = useApp((s) => s.providers)
  const [query, setQuery] = useState('')
  const [only, setOnly] = useState<Set<string>>(new Set())
  // What is asked about stays written in the dialog while it closes.
  const [asking, setAsking] = useState<{ open: boolean; agents: Agent[] }>({ open: false, agents: [] })

  useEffect(() => {
    void loadHistory()
  }, [])

  const familyOf = useCallback((a: Agent) => providerFamily(a.provider, providers), [providers])
  const whereOf = useCallback(
    (a: Agent) => (a.workspaceId ? (workspaces[a.workspaceId] ?? archivedWorkspaces[a.workspaceId]) : undefined),
    [workspaces, archivedWorkspaces],
  )
  const projectOf = useCallback((a: Agent) => whereOf(a)?.projectName || folderName(a.cwd), [whereOf])
  const branchOf = useCallback(
    (a: Agent) => {
      const w = whereOf(a)
      return w?.kind === 'worktree' ? w.branch : undefined
    },
    [whereOf],
  )

  const archived = useMemo(() => (agents ?? []).filter((a) => a.archived), [agents])
  // The agents there are archived conversations of, most first.
  const families = useMemo(() => {
    const counts = new Map<string, number>()
    for (const a of archived) counts.set(familyOf(a), (counts.get(familyOf(a)) ?? 0) + 1)
    return [...counts].sort((a, b) => b[1] - a[1])
  }, [archived, familyOf])

  const shown = useMemo(
    () =>
      rank(
        archived.filter((a) => !only.size || only.has(familyOf(a))),
        query,
        (a) => [a.title, projectOf(a), branchOf(a), a.provider],
      ),
    [archived, only, familyOf, query, projectOf, branchOf],
  )
  // In groups, newest first: by day, or by project (the one spoken to last first).
  const groups = useMemo(() => {
    const list = query.trim() ? shown : [...shown].sort((a, b) => lastAt(b).localeCompare(lastAt(a)))
    const by = new Map<string, Agent[]>()
    for (const a of list) {
      const key = group === 'time' ? timeGroup(lastAt(a)) : projectOf(a)
      by.set(key, [...(by.get(key) ?? []), a])
    }
    return [...by]
  }, [shown, group, query, projectOf])
  const ordered = useMemo(() => groups.flatMap(([, rows]) => rows), [groups])

  const pick = useCallback((a: Agent) => openFromHistory(a), [])
  const { active, setActive, onKeyDown, listRef } = useListNav(ordered, pick)

  const ids = useMemo(() => ordered.map((a) => a.id), [ordered])
  const { picked, tick, tickOne, state, clear } = usePicked(ids)
  const chosen = ordered.filter((a) => picked.has(a.id))
  const ticking = chosen.length > 0
  const ask = (which: Agent[]) => setAsking({ open: true, agents: which })
  const toggle = (family: string) =>
    setOnly((prev) => {
      const next = new Set(prev)
      if (next.has(family)) next.delete(family)
      else next.add(family)
      return next.size === families.length ? new Set() : next
    })

  let index = -1
  return (
    <div className="flex h-full flex-col">
      <div className="drag h-10 shrink-0" />
      <div className="mx-auto flex w-full max-w-[820px] flex-col gap-4 px-6 pt-4 pb-2">
        <div className="flex items-baseline gap-2.5">
          <h1 className="text-[22px] leading-tight font-semibold">{t('Archive')}</h1>
          {agents && (
            <span className="text-[13px] text-muted-foreground/80">
              {plural(archived.length, '1 conversation', '{} conversations')}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Input
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setActive(0)
            }}
            onKeyDown={onKeyDown}
            placeholder={t('Search titles, projects and branches')}
            className="h-9 min-w-0 flex-1 text-[14px]"
          />
          {families.length > 1 && (
            <div
              className="flex h-9 shrink-0 items-center gap-0.5 rounded-lg bg-muted p-[3px]"
              data-testid="archive-agents"
            >
              {families.map(([family, count]) => {
                const on = only.has(family)
                const label = providers.find((p) => p.family === family)?.label ?? family
                return (
                  <Tip key={family} label={`${label} · ${count}`}>
                    <button
                      type="button"
                      aria-pressed={on}
                      aria-label={label}
                      onClick={() => {
                        toggle(family)
                        setActive(0)
                      }}
                      className={cn(
                        'flex h-[30px] w-[30px] items-center justify-center rounded-md transition-colors',
                        on ? 'bg-background shadow-xs' : 'hover:bg-background/60',
                        only.size > 0 && !on && 'opacity-45 grayscale',
                      )}
                    >
                      <ProviderMark family={family} size={16} />
                    </button>
                  </Tip>
                )
              })}
            </div>
          )}
          <Segmented
            value={group}
            options={[
              { id: 'time', label: <Clock className="size-[15px]" />, title: t('Group by time') },
              { id: 'project', label: <Folder className="size-[15px]" />, title: t('Group by project') },
            ]}
            onChange={(next: Group) => {
              useHistory.setState({ group: next })
              setActive(0)
            }}
          />
        </div>
        {ticking && (
          <div className="-mb-1 flex h-8 items-center gap-3 px-1" data-testid="history-bar">
            <Tick on={state(ids)} onChange={(on) => tick(ids, on)} label={t('Select all')} />
            <span className="text-[12.5px] text-muted-foreground">
              {plural(chosen.length, '1 conversation selected', '{} conversations selected')}
            </span>
            <div className="flex-1" />
            <Button variant="ghost" size="sm" onClick={clear}>
              {t('Cancel')}
            </Button>
            <Button variant="destructive" size="sm" onClick={() => ask(chosen)}>
              <Trash2 />
              {t('Delete permanently')}
            </Button>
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
        {agents && ordered.length === 0 && (
          <div className="flex flex-col items-center gap-2 p-10 text-center text-[14px] text-muted-foreground">
            <ArchiveRestore className="size-5 opacity-60" />
            {query.trim() || only.size ? t('No matching archived conversations') : t('No archived conversations')}
          </div>
        )}
        <div ref={listRef} role="listbox" aria-label={t('Archive')} className="mx-auto w-full max-w-[820px] px-4">
          {groups.map(([key, rows]) => (
            <div key={key} className="mt-5 first:mt-2">
              <div className="flex items-center gap-1.5 px-3 pb-1 text-[12.5px] font-medium text-muted-foreground">
                {group === 'project' && <Folder className="size-3.5" />}
                <span className="truncate">{group === 'time' ? t(key) : key}</span>
                <span className="font-normal text-muted-foreground/70">{rows.length}</span>
              </div>
              {rows.map((a) => {
                index += 1
                const at = index
                const branch = branchOf(a)
                const on = picked.has(a.id)
                return (
                  <div
                    key={a.id}
                    data-index={at}
                    data-testid="history-row"
                    onMouseMove={() => setActive(at)}
                    className={cn(
                      'group flex h-[38px] items-center rounded-lg',
                      on ? 'bg-primary/8' : at === active ? 'bg-accent' : 'hover:bg-accent/60',
                    )}
                  >
                    {/* The agent's mark; on hover (or while some are ticked) the box that ticks it. */}
                    <span className="relative flex size-4 shrink-0 items-center justify-center pl-3 box-content">
                      <span className={cn('flex', ticking ? 'invisible' : 'group-hover:invisible')}>
                        <ProviderMark family={familyOf(a)} size={16} />
                      </span>
                      <span
                        className={cn(
                          'absolute inset-y-0 right-0 flex items-center',
                          !ticking && 'invisible group-hover:visible',
                        )}
                      >
                        <Tick on={on} onChange={(next, range) => tickOne(a.id, next, range)} label={a.title} />
                      </span>
                    </span>
                    <button
                      type="button"
                      role="option"
                      aria-selected={at === active}
                      onClick={() => pick(a)}
                      className="flex h-full min-w-0 flex-1 items-center gap-3 pr-1 pl-3 text-left outline-none"
                    >
                      <span className="min-w-0 flex-1 truncate text-[14px]">{a.title}</span>
                      {branch && (
                        <span className="flex shrink-0 items-center gap-1 font-mono text-[11.5px] text-muted-foreground">
                          <GitBranch className="size-3" />
                          <span className="max-w-[180px] truncate">{branch}</span>
                        </span>
                      )}
                      {group === 'time' && (
                        <span className="flex max-w-[160px] shrink-0 items-center gap-1 text-[12px] text-muted-foreground">
                          <Folder className="size-3 shrink-0" />
                          <span className="truncate">{projectOf(a)}</span>
                        </span>
                      )}
                    </button>
                    <span className="flex w-16 shrink-0 justify-end pr-2">
                      <span className="text-[12px] text-muted-foreground/80 tabular-nums group-hover:hidden">
                        {when(lastAt(a))}
                      </span>
                      <Tip label={t('Delete permanently')}>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          className="hidden text-muted-foreground group-hover:inline-flex hover:text-destructive"
                          aria-label={t('Delete permanently')}
                          onClick={() => ask([a])}
                        >
                          <Trash2 className="size-4" />
                        </Button>
                      </Tip>
                    </span>
                  </div>
                )
              })}
            </div>
          ))}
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

registerPage({ id: 'history', label: 'Archive', icon: <Archive />, component: ArchivePage, sidebarOrder: 20 })
registerCommands([
  {
    id: 'page.history',
    label: 'Archive',
    group: 'Go to',
    keywords: ['history', 'sessions', 'archived', 'restore', 'delete'],
    run: () => showPage('history'),
  },
])
