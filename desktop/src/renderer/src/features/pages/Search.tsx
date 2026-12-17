// Search: every workspace and conversation found by its title, project or
// branch as it is typed, and opened from the keyboard.

import { GitBranch, MessageSquare, Search as SearchIcon, SquareStack } from 'lucide-react'
import { useCallback, useMemo, useState } from 'react'
import { type Agent, folderName, type Workspace } from '@aries/core/model'
import { workspaceNamedBy, workspaceTitle } from '@aries/core/sidebar'
import { t, tf } from '@/i18n'
import { registerCommands, registerPage } from '@/lib/registry'
import { ago, cn } from '@/lib/utils'
import { openAgent, openWorkspace, showPage, useApp } from '@/store/app'
import { StatusDot } from '../StatusDot'
import { openFromHistory, useArchivedAgents } from './History'
import { rank } from './match'
import { workspaceOwnName } from './records'
import { Empty, Keys, Page, SearchField, useListNav } from '@/components/blocks'

export interface Found {
  kind: 'workspace' | 'agent'
  id: string
  title: string
  /** The project and where, in words. */
  where: string
  branch?: string
  at: string
  status: string
  worktree?: boolean
  /** An archived conversation: opening it restores it first. */
  archived?: Agent
}

function agentStatus(a: Agent): string {
  if (a.pending.length) return 'needs_input'
  if (a.status === 'running' || a.status === 'initializing') return 'running'
  if (a.continueAt) return 'waiting'
  if (a.status === 'error') return 'failed'
  return a.requiresAttention ? 'done' : ''
}

/** Where a conversation is, in words: its project, and its workspace when someone named it. */
function whereIn(w: Workspace | undefined, cwd: string): string {
  const project = w ? w.projectName || folderName(w.projectRoot) : folderName(cwd)
  const own = w ? workspaceOwnName(w) : ''
  return own ? `${project} · ${own}` : project
}

/**
 * Everything one can open by name: workspaces and their conversations. A
 * workspace goes by its conversation's title, as the sidebar names it, and
 * that conversation is not listed again on its own.
 */
export function useFindable(): Found[] {
  const workspaces = useApp((s) => s.workspaces)
  const agents = useApp((s) => s.agents)
  return useMemo(() => {
    const live = Object.values(workspaces).filter((w) => !w.archiving)
    const namedBy = new Set(live.map((w) => workspaceNamedBy(w, agents)?.id).filter(Boolean))
    const ws: Found[] = live.map((w: Workspace) => ({
      kind: 'workspace',
      id: w.id,
      title: workspaceTitle(w, agents),
      where: whereIn(w, w.projectRoot),
      branch: w.branch,
      at: w.activityAt,
      status: w.status,
      worktree: w.kind === 'worktree',
    }))
    const conversations: Found[] = Object.values(agents)
      .filter((a) => !a.archived && !a.parentId && a.workspaceId && workspaces[a.workspaceId] && !namedBy.has(a.id))
      .map((a) => {
        const w = workspaces[a.workspaceId!]
        return {
          kind: 'agent',
          id: a.id,
          title: a.title,
          where: whereIn(w, a.cwd),
          branch: w?.branch,
          at: a.lastUserMessageAt || a.updatedAt,
          status: agentStatus(a),
        }
      })
    return [...ws, ...conversations].sort((a, b) => b.at.localeCompare(a.at))
  }, [workspaces, agents])
}

/** The archived conversations, once something is being searched for: they come after the live ones. */
export function useArchivedFindable(searching: boolean): Found[] {
  const archived = useArchivedAgents(searching)
  const workspaces = useApp((s) => s.workspaces)
  const agents = useApp((s) => s.agents)
  return useMemo(
    () =>
      archived
        .filter((a) => !agents[a.id])
        .map((a) => {
          const w = a.workspaceId ? workspaces[a.workspaceId] : undefined
          return {
            kind: 'agent' as const,
            id: a.id,
            title: a.title,
            where: whereIn(w, a.cwd),
            branch: w?.branch,
            at: a.lastUserMessageAt || a.updatedAt,
            status: '',
            archived: a,
          }
        })
        .sort((a, b) => b.at.localeCompare(a.at)),
    [archived, agents, workspaces],
  )
}

/** How many archived conversations a search shows. */
export const ARCHIVED_SHOWN = 20

export const foundFields = (f: Found) => [f.title, f.where, f.branch]

export function openFound(f: Found): void {
  if (f.archived) void openFromHistory(f.archived)
  else if (f.kind === 'workspace') openWorkspace(f.id)
  else openAgent(f.id)
}

export function FoundRow({
  item,
  active,
  onClick,
  onHover,
}: {
  item: Found
  active: boolean
  onClick: () => void
  onHover?: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      onMouseMove={onHover}
      className={cn(
        'group flex h-11 w-full items-center gap-3 rounded-lg px-3 text-left text-[13px] outline-none',
        active ? 'bg-accent' : 'hover:bg-accent/60',
      )}
    >
      <span className="relative flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground [&_svg]:size-3.5">
        {item.kind === 'workspace' ? <SquareStack /> : <MessageSquare />}
        {item.status && (
          <StatusDot
            status={item.status}
            className="absolute -right-0.5 -bottom-0.5 size-[7px] ring-2 ring-background"
          />
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-foreground">{item.title}</span>
        <span className="flex min-w-0 items-center gap-1 text-[11.5px] text-muted-foreground">
          <span className="truncate">{item.where}</span>
          {item.archived && <span className="shrink-0">· {t('Archived')}</span>}
          {item.branch && item.kind === 'workspace' && (
            <>
              <GitBranch className="size-3 shrink-0 opacity-70" />
              <span className="truncate">{item.branch}</span>
            </>
          )}
        </span>
      </span>
      <span className="shrink-0 text-[11.5px] text-muted-foreground">{active ? <Keys keys="↵" /> : ago(item.at)}</span>
    </button>
  )
}

function SearchPage() {
  const all = useFindable()
  const [query, setQuery] = useState('')
  const archivedAll = useArchivedFindable(query.trim() !== '')
  // Workspaces first, then conversations, each best first: the arrows go down the list as it shows.
  const { found, workspaces, conversations, archived } = useMemo(() => {
    const ranked = rank(all, query, foundFields).slice(0, query.trim() ? 80 : 30)
    const workspaces = ranked.filter((f) => f.kind === 'workspace')
    const conversations = ranked.filter((f) => f.kind === 'agent')
    // Archived ones only when something is asked for, after the live ones.
    const archived = query.trim() ? rank(archivedAll, query, foundFields).slice(0, ARCHIVED_SHOWN) : []
    return { found: [...workspaces, ...conversations, ...archived], workspaces, conversations, archived }
  }, [all, archivedAll, query])
  const pick = useCallback((f: Found) => openFound(f), [])
  const { active, setActive, onKeyDown, listRef } = useListNav(found, pick)

  const group = (title: string, items: Found[]) =>
    items.length > 0 && (
      <div className="mb-4">
        <div className="px-3 pb-1 text-[11.5px] font-medium text-muted-foreground">{title}</div>
        {items.map((item) => {
          const index = found.indexOf(item)
          return (
            <div key={`${item.kind}:${item.id}`} data-index={index}>
              <FoundRow
                item={item}
                active={index === active}
                onClick={() => pick(item)}
                onHover={() => setActive(index)}
              />
            </div>
          )
        })}
      </div>
    )

  return (
    <Page title={t('Search')}>
      <SearchField
        large
        autoFocus
        value={query}
        onChange={(q) => {
          setQuery(q)
          setActive(0)
        }}
        onKeyDown={onKeyDown}
        placeholder={t('Search workspaces and conversations by title, project or branch')}
        className="mb-5"
      />
      <div ref={listRef} role="listbox" aria-label={t('Results')}>
        {all.length === 0 ? (
          <Empty icon={<SearchIcon />} title={t('Nothing to search yet')}>
            {t('Workspaces and their conversations show here once you start one.')}
          </Empty>
        ) : found.length === 0 ? (
          <Empty icon={<SearchIcon />} title={tf('No results for “{}”', query.trim())}>
            {t('Archived conversations are in')}{' '}
            <button
              type="button"
              className="text-foreground underline underline-offset-2"
              onClick={() => showPage('history')}
            >
              {t('History')}
            </button>
          </Empty>
        ) : (
          <>
            {group(t('Workspaces'), workspaces)}
            {group(t('Conversations'), conversations)}
            {group(t('Archived'), archived)}
          </>
        )}
      </div>
    </Page>
  )
}

registerPage({ id: 'search', label: 'Search', icon: <SearchIcon />, component: SearchPage, sidebarOrder: 10 })
registerCommands([
  {
    id: 'page.search',
    label: 'Search',
    group: 'Go to',
    keywords: ['find', 'workspaces', 'conversations'],
    run: () => showPage('search'),
  },
])
