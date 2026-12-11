// Import: the Claude Code and Codex sessions on this host that Aries does
// not have yet, one at a time or by project, each as a conversation in its
// folder's project.

import { ChevronRight, ChevronsDownUp, ChevronsUpDown, Download, FolderGit2, Folder, MessageSquare } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { create } from 'zustand'
import { Button } from '@/components/ui/button'
import { agentOf, folderName } from '@aries/core/model'
import { registerCommands, registerPage } from '@/lib/registry'
import { ago, cn, tildify } from '@/lib/utils'
import { plural, t, tf } from '@/i18n'
import { client, failed, goBack, notify, openAgent, showPage, upsertAgent, useApp } from '@/store/app'
import { openImportProjects } from './dialogStore'
import { type ImportProject, importProjectsOf, type RecentSession, sessionOf } from './records'
import { Tick, usePicked } from './pick'
import { Mark } from '../composer/marks'
import { importChoice } from '../agent/pickers'
import { Badge, Empty, ErrorLine, Loading, Page, SearchField, Segmented, Spinner } from '@/components/blocks'

// ---------------------------------------------------------------------------
// Importing, one session after another: each loads a conversation on the
// host, and all at once would start them all at once.

interface ImportState {
  /** Handles being imported now or waiting their turn. */
  busy: Set<string>
  /** Handles imported while this page was open. */
  done: Set<string>
  progress?: { done: number; total: number }
}

export const useImporting = create<ImportState>(() => ({ busy: new Set(), done: new Set() }))

async function importOne(s: RecentSession): Promise<string | null> {
  useImporting.setState((st) => ({ busy: new Set(st.busy).add(s.handle) }))
  try {
    // Settings › New conversations for its agent, where the session's own record does not name its model.
    const choice = importChoice(useApp.getState().providers.find((p) => p.id === s.provider))
    const payload = await client.request(
      'import_agent_request',
      {
        providerId: s.provider,
        providerHandleId: s.handle,
        cwd: s.cwd,
        ...(s.title ? { title: s.title } : {}),
        ...(choice.model ? { modelId: choice.model } : {}),
        ...(choice.thinkingId ? { thinkingOptionId: choice.thinkingId } : {}),
        ...(choice.modeId ? { modeId: choice.modeId } : {}),
      },
      120_000,
    )
    const agent = agentOf(payload.agent)
    if (agent) upsertAgent(agent)
    useImporting.setState((st) => ({ done: new Set(st.done).add(s.handle) }))
    return agent?.id ?? null
  } finally {
    useImporting.setState((st) => {
      const busy = new Set(st.busy)
      busy.delete(s.handle)
      return { busy }
    })
  }
}

/** One session, opened once it is in. */
export async function importSession(s: RecentSession): Promise<void> {
  try {
    const id = await importOne(s)
    if (id) openAgent(id)
  } catch (error) {
    failed(t('Could not import the session'))(error)
  }
}

export async function importSessions(sessions: RecentSession[]): Promise<void> {
  if (!sessions.length || useImporting.getState().progress) return
  let failures = 0
  notify(tf('Importing {} sessions…', sessions.length))
  useImporting.setState({ progress: { done: 0, total: sessions.length } })
  for (const [i, s] of sessions.entries()) {
    try {
      await importOne(s)
    } catch {
      failures += 1
    }
    useImporting.setState({ progress: { done: i + 1, total: sessions.length } })
  }
  useImporting.setState({ progress: undefined })
  const imported = sessions.length - failures
  notify(
    failures
      ? tf('Imported {} sessions; {} could not be imported', imported, failures)
      : tf('Imported {} sessions', imported),
    failures ? 'error' : 'info',
  )
}

// ---------------------------------------------------------------------------

function ProviderMark({ provider }: { provider: string }) {
  return (
    <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-secondary">
      <Mark provider={provider} size={15} />
    </span>
  )
}

/** Sessions by folder, the folder of the latest first (each folder's sessions as they came, latest first). */
function byFolder(sessions: RecentSession[]): { cwd: string; sessions: RecentSession[] }[] {
  const groups = new Map<string, RecentSession[]>()
  for (const s of sessions) groups.set(s.cwd, [...(groups.get(s.cwd) ?? []), s])
  return [...groups.entries()].map(([cwd, list]) => ({ cwd, sessions: list }))
}

function SessionsTab() {
  const [query, setQuery] = useState('')
  const [sessions, setSessions] = useState<RecentSession[] | null>(null)
  const [error, setError] = useState<string>()
  const [attempt, setAttempt] = useState(0)
  // The folders folded away, and those of what a search found: each search shows all it finds at first.
  const [folded, setFolded] = useState<Set<string>>(new Set())
  const [foundFolded, setFoundFolded] = useState<Set<string>>(new Set())
  const busy = useImporting((s) => s.busy)
  const done = useImporting((s) => s.done)
  const progress = useImporting((s) => s.progress)
  const asked = useRef(0)

  useEffect(() => {
    const seq = ++asked.current
    const timer = setTimeout(
      () => {
        client
          .request(
            'fetch_recent_provider_sessions_request',
            { limit: 200, ...(query.trim() ? { query: query.trim() } : {}) },
            60_000,
          )
          .then((p) => {
            if (seq !== asked.current) return
            const list = Array.isArray(p.entries) ? p.entries : []
            setSessions(list.map(sessionOf).filter((x): x is RecentSession => !!x))
            setError(undefined)
          })
          .catch((e: Error) => seq === asked.current && setError(e.message))
      },
      query ? 250 : 0,
    )
    return () => clearTimeout(timer)
  }, [query, attempt])

  // A session with no folder cannot come in: it has no project to go to.
  const shown = useMemo(() => sessions?.filter((s) => !done.has(s.handle)) ?? null, [sessions, done])
  const importable = useMemo(() => shown?.filter((s) => s.cwd) ?? [], [shown])
  const groups = useMemo(() => byFolder(shown ?? []), [shown])
  const searching = !!query.trim()
  const hidden = searching ? foundFolded : folded
  const setHidden = searching ? setFoundFolded : setFolded
  const allHidden = groups.every((g) => hidden.has(g.cwd))
  // As shown: a ⇧ press ticks nothing in a folder folded away.
  const order = useMemo(
    () => groups.filter((g) => !hidden.has(g.cwd)).flatMap((g) => g.sessions.filter((s) => s.cwd).map((s) => s.handle)),
    [groups, hidden],
  )
  const { picked, tick, tickOne, state, clear } = usePicked(order)
  const chosen = importable.filter((s) => picked.has(s.handle))
  const all = importable.map((s) => s.handle)

  return (
    <>
      <SearchField
        autoFocus
        value={query}
        onChange={(q) => {
          setQuery(q)
          setFoundFolded(new Set())
        }}
        placeholder={t('Search sessions by what was said')}
        className="mb-4"
      />
      {error && (
        <ErrorLine
          message={tf('Could not read the sessions: {}', error)}
          onRetry={() => setAttempt((n) => n + 1)}
          className="mb-3"
        />
      )}
      {!shown && !error && <Loading rows={6} />}
      {shown && shown.length === 0 && (
        <Empty
          icon={<MessageSquare />}
          title={query.trim() ? tf('No session mentions “{}”', query.trim()) : t('Nothing to import')}
        >
          {query.trim()
            ? null
            : t('Every Claude Code, Codex, and Antigravity session on this computer is in Aries already.')}
        </Empty>
      )}
      {shown && shown.length > 0 && (
        <>
          <div
            className="sticky top-0 z-10 mb-2 flex h-10 items-center gap-3 bg-background px-3"
            data-testid="import-bar"
          >
            <Tick on={state(all)} onChange={(on) => tick(all, on)} label={t('Select all')} disabled={!all.length} />
            <span className="text-[12.5px] text-muted-foreground">
              {chosen.length
                ? plural(chosen.length, '1 session selected', '{} sessions selected')
                : plural(shown.length, '1 session', '{} sessions')}
            </span>
            <div className="flex-1" />
            {groups.length > 1 && (
              <Button
                variant="ghost"
                size="sm"
                className="text-muted-foreground"
                onClick={() => setHidden(allHidden ? new Set() : new Set(groups.map((g) => g.cwd)))}
              >
                {allHidden ? <ChevronsUpDown /> : <ChevronsDownUp />}
                {allHidden ? t('Expand all') : t('Collapse all')}
              </Button>
            )}
            {chosen.length > 0 && !progress && (
              <Button variant="ghost" size="sm" onClick={clear}>
                {t('Clear')}
              </Button>
            )}
            <Button
              size="sm"
              disabled={!chosen.length || !!progress}
              onClick={() => void importSessions(chosen).then(clear)}
            >
              {progress ? <Spinner className="size-3.5 text-primary-foreground" /> : <Download />}
              {progress
                ? tf('Importing {} of {}…', progress.done, progress.total)
                : chosen.length
                  ? plural(chosen.length, 'Import 1 session', 'Import {} sessions')
                  : t('Import')}
            </Button>
          </div>
          {/* Clipped, not hidden: a folder's row stays in sight under the bar while its sessions pass. */}
          <div className="overflow-clip rounded-xl border bg-card">
            {groups.map((g) => {
              const handles = g.sessions.filter((s) => s.cwd).map((s) => s.handle)
              const open = !hidden.has(g.cwd)
              return (
                <div
                  key={g.cwd || 'none'}
                  className="scroll-mt-10 border-t first:border-t-0"
                  data-testid="import-folder"
                >
                  <div className="sticky top-10 z-[5] bg-card">
                    <div className="flex h-9 items-center gap-3 bg-muted/40 px-3 text-[12px] font-medium text-muted-foreground">
                      <Tick
                        on={state(handles)}
                        onChange={(on) => tick(handles, on)}
                        label={tf('Select every session in {}', folderName(g.cwd) || t('No folder'))}
                        disabled={!handles.length}
                      />
                      <button
                        type="button"
                        aria-expanded={open}
                        onClick={(e) => {
                          const folder = e.currentTarget.closest('[data-testid=import-folder]')
                          setHidden((prev) => {
                            const next = new Set(prev)
                            if (open) next.add(g.cwd)
                            else next.delete(g.cwd)
                            return next
                          })
                          // Folded from its middle, its row is where the eye was, not far above.
                          if (open) requestAnimationFrame(() => folder?.scrollIntoView({ block: 'nearest' }))
                        }}
                        className="flex h-full min-w-0 flex-1 items-center gap-2 text-left outline-none hover:text-foreground focus-visible:text-foreground"
                      >
                        <ChevronRight className={cn('size-3.5 shrink-0 transition-transform', open && 'rotate-90')} />
                        <Folder className="size-3.5 shrink-0" />
                        <span className="min-w-0 truncate" title={g.cwd}>
                          {g.cwd ? tildify(g.cwd) : t('No folder')}
                        </span>
                        <span className="shrink-0 font-normal">
                          · {plural(g.sessions.length, '1 session', '{} sessions')}
                        </span>
                      </button>
                    </div>
                  </div>
                  {(open ? g.sessions : []).map((s) => (
                    <div
                      key={s.handle}
                      className={cn(
                        'group flex h-12 items-center gap-3 border-t px-3 hover:bg-accent/40',
                        picked.has(s.handle) && 'bg-accent/30',
                      )}
                      onClick={(e) => s.cwd && tickOne(s.handle, !picked.has(s.handle), e.shiftKey)}
                    >
                      <Tick
                        on={picked.has(s.handle)}
                        onChange={(on, range) => tickOne(s.handle, on, range)}
                        label={s.title}
                        disabled={!s.cwd}
                      />
                      <ProviderMark provider={s.provider} />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13px]">{s.title}</div>
                        <div className="truncate text-[11.5px] text-muted-foreground">{s.providerLabel}</div>
                      </div>
                      <span className="shrink-0 text-[11.5px] text-muted-foreground group-hover:hidden">
                        {ago(s.lastActivity)}
                      </span>
                      <Button
                        size="sm"
                        variant="outline"
                        className="hidden group-hover:inline-flex focus-visible:inline-flex"
                        disabled={busy.has(s.handle) || !s.cwd}
                        onClick={(e) => {
                          e.stopPropagation()
                          void importSession(s)
                        }}
                      >
                        {busy.has(s.handle) ? <Spinner className="size-3.5" /> : <Download />}
                        {t('Import')}
                      </Button>
                    </div>
                  ))}
                </div>
              )
            })}
          </div>
        </>
      )}
    </>
  )
}

/** By repository (every clone and worktree of one origin together), then the folders that are none. */
function groupsOf(projects: ImportProject[]): { label: string; git: boolean; items: ImportProject[] }[] {
  const groups = new Map<string, { label: string; git: boolean; items: ImportProject[] }>()
  for (const p of projects) {
    const key = p.git ? (p.remoteKey ?? `path:${p.path}`) : `plain:${p.path}`
    const group = groups.get(key) ?? { label: p.git ? (p.repository ?? p.title) : p.title, git: p.git, items: [] }
    group.items.push(p)
    groups.set(key, group)
  }
  return [...groups.values()].sort((a, b) => Number(b.git) - Number(a.git))
}

function ProjectsTab() {
  const known = useApp((s) => s.projects)
  const [found, setFound] = useState<ImportProject[] | null>(null)
  const [error, setError] = useState<string>()
  // None to begin with: what comes in is what was ticked here.
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const progress = useImporting((s) => s.progress)

  const scan = () => {
    setFound(null)
    setError(undefined)
    client
      .request('import.projects.request', {}, 120_000)
      .then((p) => setFound(importProjectsOf(p)))
      .catch((e: Error) => setError(e.message))
  }
  useEffect(scan, [])

  const knownPaths = useMemo(() => Object.values(known).map((p) => p.rootPath), [known])
  const chosen = found?.filter((p) => selected.has(p.path)) ?? []
  const sessions = chosen.flatMap((p) => p.sessions)
  const toggle = (paths: string[], on: boolean) => {
    const next = new Set(selected)
    for (const path of paths) {
      if (on) next.add(path)
      else next.delete(path)
    }
    setSelected(next)
  }

  if (error) return <ErrorLine message={tf('Could not look for projects: {}', error)} onRetry={scan} />
  if (!found)
    return (
      <div>
        <div className="mb-3 flex items-center gap-2 text-[12.5px] text-muted-foreground">
          <Spinner className="size-3.5" />
          {t('Looking for projects in your Claude Code, Codex, and Antigravity history…')}
        </div>
        <Loading rows={4} />
      </div>
    )
  if (found.length === 0)
    return <Empty icon={<FolderGit2 />} title={t('Nothing to import: every conversation here is in Aries')} />

  const allOn = found.every((p) => selected.has(p.path))
  return (
    <>
      <div className="mb-2 flex items-center gap-3 px-1">
        <label className="flex items-center gap-2 text-[12.5px] text-muted-foreground">
          <Tick
            on={allOn}
            onChange={(on) =>
              toggle(
                found.map((p) => p.path),
                on,
              )
            }
          />
          {plural(found.length, '1 folder', '{} folders')} ·{' '}
          {plural(
            found.reduce((n, p) => n + p.sessions.length, 0),
            '1 conversation',
            '{} conversations',
          )}
        </label>
        <div className="flex-1" />
        <Button
          variant="ghost"
          size="sm"
          disabled={!sessions.length || !!progress}
          onClick={() => void importSessions(sessions).then(() => setSelected(new Set()))}
        >
          {progress ? <Spinner className="size-3.5 text-primary-foreground" /> : <Download />}
          {progress
            ? tf('Importing {} of {}…', progress.done, progress.total)
            : chosen.length
              ? tf('Import {} projects', chosen.length)
              : t('Import')}
        </Button>
      </div>
      <div className="overflow-hidden rounded-xl border bg-card">
        {groupsOf(found).map((g) => (
          <div key={g.label + g.items[0].path} className="border-t first:border-t-0">
            <div className="flex h-9 items-center gap-2 bg-muted/40 px-3 text-[12px] font-medium text-muted-foreground">
              {g.git ? <FolderGit2 className="size-3.5" /> : <Folder className="size-3.5" />}
              <span className="truncate">{g.label}</span>
            </div>
            {g.items.map((p) => (
              <label
                key={p.path}
                className="flex min-h-11 cursor-default items-center gap-3 border-t px-3 py-2 hover:bg-accent/40"
              >
                <Tick on={selected.has(p.path)} onChange={(on) => toggle([p.path], on)} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-[13px]">
                    <span className="truncate">{p.title || folderName(p.path)}</span>
                    {knownPaths.includes(p.path) && <Badge>{t('In Aries')}</Badge>}
                  </div>
                  <div className="truncate text-[11.5px] text-muted-foreground">
                    {tildify(p.path)} · {plural(p.sessions.length, '1 conversation', '{} conversations')}
                    {p.sources.length ? ` · ${p.sources.join(', ')}` : ''}
                  </div>
                </div>
                <span className="shrink-0 text-[11.5px] text-muted-foreground">{ago(p.lastActivity)}</span>
              </label>
            ))}
          </div>
        ))}
      </div>
    </>
  )
}

function ImportPage({ params }: { params?: Record<string, string> }) {
  const [tab, setTab] = useState<'sessions' | 'projects'>(params?.tab === 'projects' ? 'projects' : 'sessions')
  useEffect(() => {
    if (params?.tab === 'projects' || params?.tab === 'sessions') setTab(params.tab)
  }, [params?.tab])
  return (
    <Page
      onBack={goBack}
      title={t('Import')}
      about={t(
        "Claude Code, Codex, and Antigravity sessions on this computer that are not in Aries yet. Each comes in as a conversation, in its folder's project.",
      )}
      actions={
        <Segmented
          value={tab}
          onChange={setTab}
          options={[
            { id: 'sessions', label: t('Sessions') },
            { id: 'projects', label: t('Projects') },
          ]}
        />
      }
    >
      {tab === 'sessions' ? <SessionsTab /> : <ProjectsTab />}
    </Page>
  )
}

/** The way to the projects of Claude Code's and Codex's history, from the New workspace page ("Import projects"). */
export function ImportLink() {
  return (
    <Button variant="ghost" size="sm" onClick={openImportProjects}>
      <Download />
      {t('Import projects')}
    </Button>
  )
}

registerPage({ id: 'import', label: 'Import', icon: <Download />, component: ImportPage })
registerCommands([
  {
    id: 'page.import',
    label: 'Import sessions',
    group: 'Go to',
    keywords: ['claude', 'codex', 'antigravity', 'resume'],
    run: () => showPage('import'),
  },
  {
    id: 'page.import-projects',
    label: 'Import projects',
    group: 'Actions',
    keywords: ['claude', 'codex', 'antigravity', 'resume'],
    run: openImportProjects,
  },
])
