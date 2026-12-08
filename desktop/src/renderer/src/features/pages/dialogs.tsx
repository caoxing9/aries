// The pages' dialogs: shadcn's dialog around a column as wide as each says (a
// title, what it holds, Cancel and its own button at the foot). An update's
// changes, importing projects, renaming a project, and another computer's
// folders. (Reporting an issue and a workspace's labels are the frame's,
// `features/shell`; where links open, the timeline's.)

import {
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  Folder,
  FolderPlus,
  RotateCw,
  ArrowUp,
} from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogCloseButton,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { plural, t, tf, useZh } from '@/i18n'
import { folderName } from '@aries/core/model'
import { cn } from '@/lib/utils'
import { client, useApp } from '@/store/app'
import { Input, Spinner } from '@/components/blocks'
import type { ReleaseNotes } from '../../../../shared/bridge'
import { Markdown } from '../timeline/Markdown'
import { Mark } from '../shell/Mark'
import { useHosts } from '../hosts/store'
import { closeDialog, useDialog } from './dialogStore'
import { importSessions, useImporting } from './Import'
import { renameProject } from './Projects'
import { agoLong, importGroups } from './dialogLib'
import { type ImportProject, importDefaults, importProjectsOf } from './records'

// ---------------------------------------------------------------------------
// The frame

/** A dialog: its title, then what it holds, `width` wide (420 unless it says). */
export function Sheet({
  open = true,
  onOpenChange = (o) => !o && closeDialog(),
  title,
  width = 420,
  children,
  className,
}: {
  open?: boolean
  onOpenChange?: (open: boolean) => void
  title: ReactNode
  width?: number
  children: ReactNode
  className?: string
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        aria-describedby={undefined}
        className={cn('flex max-h-[86vh] flex-col gap-4 sm:max-w-none', className)}
        style={{ width: `min(${width}px, 92vw)` }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  )
}

/** Cancel, then the dialog's own button, at its foot. */
export function Actions({ children, onCancel = closeDialog }: { children?: ReactNode; onCancel?: () => void }) {
  return (
    <div className="flex justify-end gap-2">
      <Button variant="secondary" onClick={onCancel}>
        {t('Cancel')}
      </Button>
      {children}
    </div>
  )
}

const Hint = ({ children, className }: { children: ReactNode; className?: string }) => (
  <p className={cn('text-[13px] leading-[18px] text-muted-foreground', className)}>{children}</p>
)

/** Whether the computer connected to is this Mac (a space of it), not another one. */
export function onThisMac(): boolean {
  const s = useHosts.getState().state
  return !s || !s.current || s.spaces.some((x) => x.id === s.current)
}

/** The connected computer's home folder, as its projects' paths show it, or `/`. */
export function hostHome(): string {
  for (const p of Object.values(useApp.getState().projects)) {
    const m = /^\/(Users|home)\/[^/]+/.exec(p.rootPath)
    if (m) return m[0]
  }
  return '/'
}

// ---------------------------------------------------------------------------
// An update

/** A change's kind, from its title's conventional-commit type: its label and its tag's color. */
const KINDS: Record<string, { label: string; className: string }> = {
  feat: { label: 'Added', className: 'bg-primary/12 text-primary' },
  fix: { label: 'Fixed', className: 'bg-success/12 text-success' },
  style: { label: 'Design', className: 'bg-warning/14 text-warning' },
  perf: { label: 'Faster', className: 'bg-success/12 text-success' },
}
const OTHER_KIND = { label: 'Improved', className: 'bg-foreground/[0.07] text-muted-foreground' }

/** `fix(desktop): a row's hover` as its kind and `A row's hover`. */
function changeOf(title: string): { kind: { label: string; className: string }; text: string } {
  const m = /^(\w+)(?:\([^)]*\))?!?:\s*(.+)$/.exec(title)
  if (!m) return { kind: OTHER_KIND, text: title }
  const text = m[2].charAt(0).toUpperCase() + m[2].slice(1)
  return { kind: KINDS[m[1].toLowerCase()] ?? OTHER_KIND, text }
}

function releaseDate(iso: string | undefined, zh: boolean): string {
  if (!iso) return ''
  const d = new Date(iso)
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleDateString(zh ? 'zh-CN' : 'en-US', { month: 'long', day: 'numeric' })
}

const RELEASES_PAGE = 'https://github.com/caoxing9/aries/releases'

/** One release: its version and date over a hairline, then each change with its kind. */
function ReleaseSection({ release, zh }: { release: ReleaseNotes; zh: boolean }) {
  return (
    <section className="flex flex-col gap-2.5">
      <div className="flex items-center gap-2.5">
        <span className="text-[13px] font-semibold">v{release.version}</span>
        <span className="text-[12px] text-muted-foreground">{releaseDate(release.date, zh)}</span>
        <span className="h-px flex-1 bg-border/70" />
      </div>
      {release.changes.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">{t('No notes for this release')}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {release.changes.map((c, i) => {
            const { kind, text } = changeOf(c.title)
            return (
              <li key={i} className="flex items-start gap-2.5">
                <span
                  className={cn(
                    'mt-px flex h-5 min-w-[46px] shrink-0 items-center justify-center rounded-md px-1.5 text-[11px] font-medium',
                    kind.className,
                  )}
                >
                  {t(kind.label)}
                </span>
                <span className="selectable min-w-0 flex-1 text-[13.5px] leading-[21px]">
                  {text}
                  {c.pr && (
                    <button
                      type="button"
                      className="ml-1.5 text-[12px] text-muted-foreground/80 hover:text-foreground hover:underline"
                      onClick={() => void window.aries.openExternal(`https://github.com/caoxing9/aries/pull/${c.pr}`)}
                    >
                      #{c.pr}
                    </button>
                  )}
                </span>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

function UpdateDialog() {
  const zh = useZh()
  const [state, setState] = useState<Awaited<ReturnType<typeof window.aries.updates.state>> | null>(null)
  const [current, setCurrent] = useState('')
  const [installing, setInstalling] = useState(false)
  // The releases since this one, from GitHub; `null` when they could not be read (the feed's notes then), `undefined` while loading.
  const [releases, setReleases] = useState<ReleaseNotes[] | null | undefined>(undefined)
  useEffect(() => {
    void window.aries.updates.state().then(setState)
    void window.aries.appInfo().then((a) => setCurrent(a.version))
    // A release newer than the downloaded one, looked for now: once fetched, this shows it instead.
    void window.aries.updates.check()
    return window.aries.updates.onState(setState)
  }, [])
  const version = state && 'version' in state ? state.version : ''
  useEffect(() => {
    if (!current || !version) return
    let live = true
    void window.aries.updates.changelog(current, version).then((r) => live && setReleases(r && r.length > 0 ? r : null))
    return () => {
      live = false
    }
  }, [current, version])
  const notes = state?.status === 'ready' ? (state.notes ?? '') : ''
  const failed = state?.status === 'error' ? state.message : null
  const canInstall = state?.status === 'ready'
  const label =
    !canInstall && !failed
      ? t('Download')
      : installing
        ? t('Installing…')
        : failed
          ? t('Retry')
          : t('Restart to update')
  const press = () => {
    if (canInstall) {
      setInstalling(true)
      window.aries.updates.install()
    } else if (failed) {
      void window.aries.updates.check()
    } else {
      void window.aries.openExternal(`${RELEASES_PAGE}/latest`)
    }
  }
  const count = releases?.reduce((n, r) => n + r.changes.length, 0) ?? 0
  return (
    <Dialog open onOpenChange={(o) => !o && closeDialog()}>
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[80vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-none"
        style={{ width: 'min(540px, 92vw)' }}
        // Its own button takes the focus (Return restarts), not the first link.
        onOpenAutoFocus={(e) => {
          e.preventDefault()
          ;(e.currentTarget as HTMLElement | null)?.querySelector<HTMLElement>('[data-update-primary]')?.focus()
        }}
      >
        <div className="flex items-center gap-4 px-6 pt-6 pb-5">
          <Mark size={48} />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <DialogTitle className="text-[17px] leading-6 font-semibold">
              {tf('Aries {} is ready', version)}
            </DialogTitle>
            <DialogDescription className="text-[13px] text-muted-foreground">
              {[
                tf('You have {}', current),
                releases ? plural(releases.length, '1 release', '{} releases') : null,
                count > 0 ? plural(count, '1 change', '{} changes') : null,
              ]
                .filter(Boolean)
                .join(' · ')}
            </DialogDescription>
          </div>
          <DialogCloseButton className="-mt-0.5 -mr-1.5 self-start" />
        </div>
        <div className="scroll-thin min-h-[96px] shrink overflow-y-auto px-6 pt-1 pb-6">
          {releases === undefined ? (
            <div className="flex flex-col gap-3 pt-1">
              {[72, 88, 60].map((w) => (
                <div key={w} className="flex items-center gap-2.5">
                  <span className="h-5 w-[46px] animate-pulse rounded-md bg-foreground/[0.06]" />
                  <span className="h-3.5 animate-pulse rounded bg-foreground/[0.06]" style={{ width: `${w}%` }} />
                </div>
              ))}
            </div>
          ) : releases ? (
            <div className="flex flex-col gap-6">
              {releases.map((r) => (
                <ReleaseSection key={r.version} release={r} zh={zh} />
              ))}
            </div>
          ) : notes.trim() ? (
            <Markdown text={notes} className="selectable text-[14px] leading-[22px]" />
          ) : (
            <p className="text-[13px] text-muted-foreground">{t('No notes for this release')}</p>
          )}
        </div>
        <div className="flex items-center gap-2 border-t bg-muted/30 px-6 py-3.5">
          {failed ? (
            <span className="mr-auto line-clamp-2 min-w-0 flex-1 text-[13px] text-destructive">{failed}</span>
          ) : (
            <button
              type="button"
              className="mr-auto flex items-center gap-1 rounded-sm text-[13px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
              onClick={() => void window.aries.openExternal(RELEASES_PAGE)}
            >
              {t('All releases')}
              <ArrowUpRight className="size-3.5" />
            </button>
          )}
          <Button variant="ghost" onClick={closeDialog}>
            {t('Later')}
          </Button>
          <Button data-update-primary onClick={press} disabled={installing}>
            {canInstall || failed ? <RotateCw /> : <ExternalLink />}
            {label}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Import projects

function SourceMark({ source }: { source: string }) {
  return (
    <span
      title={source}
      className={cn(
        'flex size-[15px] shrink-0 items-center justify-center rounded-[4px] text-[9px] font-semibold',
        source === 'codex' ? 'bg-foreground/85 text-background' : 'bg-primary/15 text-primary',
      )}
    >
      {source === 'codex' ? 'Cx' : source.charAt(0).toUpperCase()}
    </span>
  )
}

function ImportRow({
  p,
  label,
  nested,
  on,
  onChange,
}: {
  p: ImportProject
  label?: string
  nested: boolean
  on: boolean
  onChange: (on: boolean) => void
}) {
  return (
    <div
      role="button"
      tabIndex={-1}
      onClick={() => onChange(!on)}
      className={cn(
        'flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent/60',
        nested && 'pl-8',
      )}
    >
      <Checkbox checked={on} onCheckedChange={(c) => onChange(c === true)} onClick={(e) => e.stopPropagation()} />
      <div className="flex min-w-0 flex-1 items-baseline gap-2">
        {label && <span className="max-w-[220px] shrink-0 truncate text-[13px] font-medium">{label}</span>}
        <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-muted-foreground">{p.path}</span>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {p.sources.map((s) => (
          <SourceMark key={s} source={s} />
        ))}
        <span className="text-[11.5px] text-muted-foreground">
          {plural(p.sessions.length, '1 conversation', '{} conversations')}
        </span>
        <span className="text-[11.5px] text-muted-foreground/70">{agoLong(p.lastActivity)}</span>
      </div>
    </div>
  )
}

function ImportGroup({
  label,
  members,
  open: initial,
  selected,
  set,
}: {
  label: string
  members: ImportProject[]
  open: boolean
  selected: Set<string>
  set: (paths: string[], on: boolean) => void
}) {
  const [open, setOpen] = useState(initial)
  const paths = members.map((p) => p.path)
  const allOn = paths.every((p) => selected.has(p))
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent/60">
        <Checkbox checked={allOn} onCheckedChange={(c) => set(paths, c === true)} />
        <button
          type="button"
          onClick={() => setOpen(!open)}
          className="flex min-w-0 flex-1 items-center gap-1 text-left"
        >
          <ChevronRight
            className={cn('size-[13px] shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')}
          />
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{label}</span>
          <span className="text-[11.5px] text-muted-foreground">
            {plural(members.length, '1 folder', '{} folders')}
          </span>
        </button>
      </div>
      {open &&
        members.map((p) => (
          <ImportRow key={p.path} p={p} nested on={selected.has(p.path)} onChange={(on) => set([p.path], on)} />
        ))}
    </div>
  )
}

function ImportProjectsDialog() {
  const known = useApp((s) => s.projects)
  const [found, setFound] = useState<ImportProject[] | null>(null)
  const [error, setError] = useState<string>()
  const [picked, setPicked] = useState<Set<string> | null>(null)
  const [reviewing, setReviewing] = useState(false)
  const importing = useImporting((s) => !!s.progress)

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
  const selected = useMemo(
    () => picked ?? (found ? importDefaults(found, knownPaths) : new Set<string>()),
    [picked, found, knownPaths],
  )
  const chosen = found?.filter((p) => selected.has(p.path)) ?? []
  const set = (paths: string[], on: boolean) => {
    const next = new Set(selected)
    for (const path of paths) {
      if (on) next.add(path)
      else next.delete(path)
    }
    setPicked(next)
  }
  const run = () => {
    const sessions = chosen.flatMap((p) => p.sessions)
    if (!sessions.length) return
    void importSessions(sessions)
    closeDialog()
  }

  let body: ReactNode
  if (error)
    body = (
      <div className="flex items-center gap-2">
        <span className="flex-1 text-[13px] text-muted-foreground">{tf('Could not look for projects: {}', error)}</span>
        <Button variant="ghost" size="sm" onClick={scan}>
          {t('Try again')}
        </Button>
      </div>
    )
  else if (!found)
    body = (
      <div className="flex items-center gap-2 py-2 text-[13px] text-muted-foreground">
        <Spinner className="size-3.5" />
        {t('Looking for projects in your Claude Code and Codex history…')}
      </div>
    )
  else if (found.length === 0)
    body = <Hint>{t('Nothing to import: every conversation of Claude Code and Codex here is in Aries')}</Hint>
  else {
    const total = found.length
    const count = found.filter((p) => selected.has(p.path)).length
    const { groups, other } = importGroups(found)
    body = (
      <div className="flex min-h-0 flex-col gap-2">
        <div className="flex items-center gap-3 px-2 py-1">
          <Checkbox
            checked={count > 0}
            onCheckedChange={(c) =>
              set(
                found.map((p) => p.path),
                c === true,
              )
            }
          />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-[13px] font-medium">
              {count === 0
                ? t('Import projects and their conversations')
                : tf('Import {} projects and their conversations', count)}
            </span>
            <span className="text-[11.5px] text-muted-foreground">{t('From your Claude Code and Codex history')}</span>
          </div>
          <Button variant="outline" size="sm" onClick={() => setReviewing(!reviewing)}>
            <ChevronDown />
            {reviewing ? t('Hide') : tf('Review all {}', total)}
          </Button>
        </div>
        {reviewing && (
          <div className="flex min-h-0 flex-col gap-1">
            <div className="flex items-center gap-2 px-2">
              <span className="flex-1 text-[11.5px] text-muted-foreground">
                {tf('{} of {} selected', count, total)}
              </span>
              <Button
                variant="ghost"
                size="sm"
                disabled={count === total}
                onClick={() =>
                  set(
                    found.map((p) => p.path),
                    true,
                  )
                }
              >
                {t('Select all')}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={count === 0}
                onClick={() =>
                  set(
                    found.map((p) => p.path),
                    false,
                  )
                }
              >
                {t('Select none')}
              </Button>
            </div>
            <div className="scroll-thin flex max-h-[360px] flex-col gap-0.5 overflow-y-auto">
              {groups.map(([label, members]) =>
                members.length === 1 ? (
                  <ImportRow
                    key={members[0].path}
                    p={members[0]}
                    label={label}
                    nested={false}
                    on={selected.has(members[0].path)}
                    onChange={(on) => set([members[0].path], on)}
                  />
                ) : (
                  <ImportGroup
                    key={label + members[0].path}
                    label={label}
                    members={members}
                    open
                    selected={selected}
                    set={set}
                  />
                ),
              )}
              {other.length > 0 && (
                <ImportGroup label={t('Other folders')} members={other} open={false} selected={selected} set={set} />
              )}
            </div>
          </div>
        )}
      </div>
    )
  }

  return (
    <Sheet title={t('Import projects')} width={640}>
      <Hint>
        {t('The folders your Claude Code and Codex conversations ran in, as projects, with their conversations')}
      </Hint>
      {body}
      <Actions>
        <Button disabled={!chosen.length || importing} onClick={run}>
          <Download />
          {chosen.length === 0 ? t('Import') : tf('Import {} projects', chosen.length)}
        </Button>
      </Actions>
    </Sheet>
  )
}

// ---------------------------------------------------------------------------
// Rename

/** One line of text to change, Return or Save takes it. */
export function RenameSheet({
  title,
  current,
  onSave,
  onClose = closeDialog,
}: {
  title: string
  current: string
  onSave: (v: string) => void
  onClose?: () => void
}) {
  const [value, setValue] = useState(current)
  const save = () => {
    if (value.trim()) onSave(value.trim())
    onClose()
  }
  return (
    <Sheet title={title} onOpenChange={(o) => !o && onClose()}>
      <Input
        autoFocus
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault()
            save()
          }
        }}
      />
      <Actions onCancel={onClose}>
        <Button onClick={save}>{t('Save')}</Button>
      </Actions>
    </Sheet>
  )
}

// ---------------------------------------------------------------------------
// Another computer's folders

/**
 * The folders of the connected computer when it is not this Mac, browsed
 * from its home folder: a press goes into one, the arrow goes up, and the
 * button takes the folder shown (`confirm` names it: "Add “{}”").
 */
export function HostFolders({ confirm, onPick }: { confirm: string; onPick: (path: string) => void }) {
  const [cwd, setCwd] = useState(hostHome)
  const [folders, setFolders] = useState<string[] | null>(null)
  const [error, setError] = useState<string>()
  useEffect(() => {
    setFolders(null)
    setError(undefined)
    client
      .request('file_explorer_request', { cwd, path: '.', mode: 'list' })
      .then((p) => {
        const raw = (p.directory as Record<string, unknown> | undefined)?.entries
        const list = (Array.isArray(raw) ? raw : []) as Record<string, unknown>[]
        setFolders(
          list
            .filter((e) => e.kind === 'directory' && typeof e.name === 'string' && !(e.name as string).startsWith('.'))
            .map((e) => `${cwd.replace(/\/$/, '')}/${e.name as string}`)
            .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })),
        )
      })
      .catch((e: Error) => setError(e.message))
  }, [cwd])
  const name = cwd.replace(/\/$/, '').split('/').pop() || '/'
  const up = () => setCwd(cwd.replace(/\/$/, '').replace(/\/[^/]*$/, '') || '/')
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="icon-sm" aria-label={t('Up')} title={t('Up')} onClick={up}>
          <ArrowUp />
        </Button>
        <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-muted-foreground">{cwd}</span>
      </div>
      <div className="scroll-thin h-[280px] overflow-y-auto rounded-lg border border-border/60">
        {error ? (
          <p className="p-4 text-[13px] text-destructive">{error}</p>
        ) : !folders ? (
          <div className="flex justify-center pt-8">
            <Spinner />
          </div>
        ) : folders.length === 0 ? (
          <p className="p-4 text-[13px] text-muted-foreground">{t('No folders here')}</p>
        ) : (
          <div className="p-1">
            {folders.map((path) => (
              <button
                key={path}
                type="button"
                onClick={() => setCwd(path)}
                className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] hover:bg-accent"
              >
                <Folder className="size-[15px] text-muted-foreground/70" />
                <span className="min-w-0 flex-1 truncate">{folderName(path)}</span>
                <ChevronRight className="size-3.5 text-muted-foreground/70" />
              </button>
            ))}
          </div>
        )}
      </div>
      <Actions>
        <Button disabled={cwd.length <= 1} onClick={() => onPick(cwd)}>
          <FolderPlus />
          {tf(confirm, name)}
        </Button>
      </Actions>
    </div>
  )
}

// ---------------------------------------------------------------------------

/** The dialog open now, mounted once over the app. */
export function PageDialogs() {
  const dialog = useDialog((s) => s.dialog)
  if (!dialog) return null
  switch (dialog.kind) {
    case 'update':
      return <UpdateDialog />
    case 'importProjects':
      return <ImportProjectsDialog />
    case 'renameProject':
      return (
        <RenameSheet title={t('Rename project')} current={dialog.name} onSave={(v) => renameProject(dialog.id, v)} />
      )
    case 'chooseFolder':
      return (
        <Sheet title={t('Choose a project folder')} width={520}>
          <HostFolders
            confirm="Use “{}”"
            onPick={(path) => {
              closeDialog()
              dialog.onPick(path)
            }}
          />
        </Sheet>
      )
  }
}
