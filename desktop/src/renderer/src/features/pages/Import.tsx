import { ChevronRight, ChevronsDownUp, ChevronsUpDown, Download, FolderGit2, Folder, MessageSquare } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { folderName } from '@aries/core/model'
import { ago, cn, tildify } from '@/lib/utils'
import { plural, t, tf } from '@/i18n'
import { client, goBack, useApp } from '@/store/app'
import { ImportLink, importSession, importSessions, useImporting } from './importActions'
import { type ImportProject, importProjectsOf, type RecentSession, sessionOf } from './records'
import { Tick, usePicked } from './pick'
import { Mark } from '../composer/marks'
import { Badge, Empty, ErrorLine, Loading, Page, SearchField, Segmented, Spinner } from '@/components/blocks'

export { ImportLink, importSession, importSessions, useImporting }

function ProviderMark({ provider }: { provider: string }) {
  return (
    <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-secondary">
      <Mark provider={provider} size={16} />
    </span>
  )
}

function byFolder(sessions: RecentSession[]): { cwd: string; sessions: RecentSession[] }[] {
  const groups = new Map<string, RecentSession[]>()
  for (const s of sessions) {
    const bucket = groups.get(s.cwd)
    if (bucket) bucket.push(s)
    else groups.set(s.cwd, [s])
  }
  return [...groups.entries()].map(([cwd, list]) => ({ cwd, sessions: list }))
}

function SessionsTab() {
  const [query, setQuery] = useState('')
  const [sessions, setSessions] = useState<RecentSession[] | null>(null)
  const [error, setError] = useState<string>()
  const [attempt, setAttempt] = useState(0)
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

  const shown = useMemo(() => sessions?.filter((s) => !done.has(s.handle)) ?? null, [sessions, done])
  const importable = useMemo(() => shown?.filter((s) => s.cwd) ?? [], [shown])
  const groups = useMemo(() => byFolder(shown ?? []), [shown])
  const searching = !!query.trim()
  const hidden = searching ? foundFolded : folded
  const setHidden = searching ? setFoundFolded : setFolded
  const allHidden = groups.every((g) => hidden.has(g.cwd))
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
            <span className="text-sm text-muted-foreground">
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
              {progress ? <Spinner className="size-(--icon-sm) text-primary-foreground" /> : <Download />}
              {progress
                ? tf('Importing {} of {}…', progress.done, progress.total)
                : chosen.length
                  ? plural(chosen.length, 'Import 1 session', 'Import {} sessions')
                  : t('Import')}
            </Button>
          </div>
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
                    <div className="flex h-9 items-center gap-3 bg-muted/40 px-3 text-xs font-medium text-muted-foreground">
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
                          if (open) requestAnimationFrame(() => folder?.scrollIntoView({ block: 'nearest' }))
                        }}
                        className="flex h-full min-w-0 flex-1 items-center gap-2 text-left outline-none hover:text-foreground focus-visible:text-foreground"
                      >
                        <ChevronRight
                          className={cn('size-(--icon-sm) shrink-0 transition-transform', open && 'rotate-90')}
                        />
                        <Folder className="size-(--icon-sm) shrink-0" />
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
                        <div className="truncate text-sm">{s.title}</div>
                        <div className="truncate text-xs text-muted-foreground">{s.providerLabel}</div>
                      </div>
                      <span className="shrink-0 text-xs text-muted-foreground group-hover:hidden">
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
                        {busy.has(s.handle) ? <Spinner className="size-(--icon-sm)" /> : <Download />}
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
        <div className="mb-3 flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner className="size-(--icon-sm)" />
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
        <label className="flex items-center gap-2 text-sm text-muted-foreground">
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
          {progress ? <Spinner className="size-(--icon-sm) text-primary-foreground" /> : <Download />}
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
            <div className="flex h-9 items-center gap-2 bg-muted/40 px-3 text-xs font-medium text-muted-foreground">
              {g.git ? <FolderGit2 className="size-(--icon-sm)" /> : <Folder className="size-(--icon-sm)" />}
              <span className="truncate">{g.label}</span>
            </div>
            {g.items.map((p) => (
              <label
                key={p.path}
                className="flex min-h-11 cursor-default items-center gap-3 border-t px-3 py-2 hover:bg-accent/40"
              >
                <Tick on={selected.has(p.path)} onChange={(on) => toggle([p.path], on)} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-sm">
                    <span className="truncate">{p.title || folderName(p.path)}</span>
                    {knownPaths.includes(p.path) && <Badge>{t('In Aries')}</Badge>}
                  </div>
                  <div className="truncate text-xs text-muted-foreground">
                    {tildify(p.path)} · {plural(p.sessions.length, '1 conversation', '{} conversations')}
                    {p.sources.length ? ` · ${p.sources.join(', ')}` : ''}
                  </div>
                </div>
                <span className="shrink-0 text-xs text-muted-foreground">{ago(p.lastActivity)}</span>
              </label>
            ))}
          </div>
        ))}
      </div>
    </>
  )
}

export function ImportPage({ params }: { params?: Record<string, string> }) {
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
