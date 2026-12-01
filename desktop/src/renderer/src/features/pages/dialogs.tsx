// The pages' dialogs, as the NSH app's modals (`src/ui/shared/modals.rs`):
// shadcn's dialog around a column as wide as each says (a title, what it
// holds, Cancel and its own button at the foot). Reporting an issue, where
// links open, an update's changes, a workspace's labels, importing projects,
// renaming a project, and another computer's folders.

import { Check, ChevronDown, ChevronRight, Download, ExternalLink, Folder, FolderPlus, Plus, RotateCw, ArrowUp } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { isZh, plural, t, tf } from '@/i18n'
import { folderName } from '@/lib/model'
import { cn } from '@/lib/utils'
import { client, failed, useApp } from '@/store/app'
import { type LinkOpen, updateSettings, useSettings } from '@/store/settings'
import { Input, Segmented, Spinner, Switch, Textarea } from '@/components/blocks'
import { Markdown } from '../timeline/Markdown'
import { useHosts } from '../hosts/store'
import { closeDialog, openDialog, useDialog } from './dialogStore'
import { fileIssue, type IssueKind, issueUrl, type Report } from './feedback'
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
      <DialogContent aria-describedby={undefined} className={cn('flex max-h-[86vh] flex-col gap-4 sm:max-w-none', className)} style={{ width: `min(${width}px, 92vw)` }}>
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
// Report an issue

function issueEnvironment(version: string): [string, string][] {
  const { conn, agents } = useApp.getState()
  const platform = window.sophon?.platform === 'darwin' ? 'macos' : (window.sophon?.platform ?? 'unknown')
  const env: [string, string][] = [
    ['Sophon', version],
    ['System', platform],
  ]
  if (conn.status === 'open') {
    env.push(['Service', conn.version ?? ''])
    env.push(['Computer', onThisMac() ? 'this Mac' : 'another computer'])
  }
  const view = useApp.getState().view
  const agent = view.kind === 'workspace' && view.agentId ? agents[view.agentId] : undefined
  if (agent) env.push(['Agent', `${agent.provider}${agent.model ? ` · ${agent.model}` : ''}`])
  env.push(['Language', isZh() ? 'zh' : 'en'])
  return env
}

function ReportIssueDialog() {
  const [kind, setKind] = useState<IssueKind>('bug')
  const [title, setTitle] = useState('')
  const [what, setWhat] = useState('')
  const [steps, setSteps] = useState('')
  const [expected, setExpected] = useState('')
  const [withEnv, setWithEnv] = useState(true)
  const [sending, setSending] = useState(false)
  const [filed, setFiled] = useState<{ ok: true; url: string } | { ok: false; reason: string } | null>(null)
  const [version, setVersion] = useState('')
  useEffect(() => {
    void window.sophon?.appInfo?.().then((a) => setVersion(a.version))
  }, [])

  const report = (): Report => ({ title, what, steps, expected, environment: withEnv ? issueEnvironment(version) : undefined })
  const empty = !title.trim() && !what.trim()
  const submit = async () => {
    if (sending) return
    setSending(true)
    setFiled(null)
    const result = await fileIssue(kind, report())
    setSending(false)
    setFiled(result)
  }
  const area = (value: string, set: (v: string) => void, placeholder: string, h: number) => (
    <Textarea value={value} onChange={(e) => set(e.target.value)} placeholder={placeholder} className="resize-none" style={{ height: h, minHeight: h }} />
  )
  const why =
    filed && !filed.ok
      ? filed.reason === 'RateLimited'
        ? t('Too many reports from here just now: try again in a while, or open it in GitHub')
        : filed.reason === 'BadRequest'
          ? t('The report needs a title and what happened, and must not be too long')
          : t('It could not be sent now: try again, or open it in GitHub')
      : null

  return (
    <Sheet title={t('Report an issue')} width={520}>
      <Segmented<IssueKind>
        value={kind}
        onChange={setKind}
        className="self-start"
        options={[
          { id: 'bug', label: t('Bug') },
          { id: 'feature', label: t('Feature') },
          { id: 'question', label: t('Question') },
        ]}
      />
      <Input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t('Title, in a line')} />
      {kind === 'bug' && (
        <div className="flex flex-col gap-3">
          {area(what, setWhat, t('What happened'), 84)}
          {area(steps, setSteps, t('Steps to make it happen again'), 64)}
          {area(expected, setExpected, t('What you expected'), 48)}
        </div>
      )}
      {kind === 'feature' && (
        <div className="flex flex-col gap-3">
          {area(what, setWhat, t('What it would do'), 84)}
          {area(steps, setSteps, t('Why you want it'), 64)}
        </div>
      )}
      {kind === 'question' && area(what, setWhat, t('Your question'), 120)}
      <label className="flex items-center gap-3">
        <Switch checked={withEnv} onCheckedChange={setWithEnv} />
        <span className="flex-1 text-[13px] text-muted-foreground">{t("Include Sophon's and the service's versions and the system (nothing of yours)")}</span>
      </label>
      {filed?.ok ? (
        <div className="flex flex-col gap-3">
          <p className="text-[13px] text-success">{t('Submitted. Thank you! It is a public issue on GitHub now')}</p>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => void window.sophon.openExternal(filed.url)}>
              <ExternalLink />
              {t('View the issue')}
            </Button>
            <Button onClick={closeDialog}>{t('Done')}</Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {why && <p className="text-[13px] text-destructive">{why}</p>}
          <p className="text-[13px] text-muted-foreground/70">{t("Submitted as a public GitHub issue for Sophon's developers: no account needed")}</p>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={closeDialog}>
              {t('Cancel')}
            </Button>
            <Button
              variant="secondary"
              disabled={empty}
              onClick={() => {
                void window.sophon.openExternal(issueUrl(kind, report()))
                closeDialog()
              }}
            >
              <ExternalLink />
              {t('Open in GitHub')}
            </Button>
            <Button disabled={empty || sending} onClick={() => void submit()}>
              {sending && <Spinner className="size-3.5 text-primary-foreground" />}
              {t('Submit')}
            </Button>
          </div>
        </div>
      )}
    </Sheet>
  )
}

// ---------------------------------------------------------------------------
// Where links open

/** Opens `url` beside the conversation, for whoever shows web pages there; `true` when one took it. */
function openBeside(url: string): boolean {
  const event = new CustomEvent('sophon:open-link', { detail: url, cancelable: true })
  window.dispatchEvent(event)
  return event.defaultPrevented
}

/**
 * A web link pressed in a reply: where Settings says (beside the
 * conversation, or the default browser), asked the first time.
 * `system` (⌘-pressed): the default browser, whatever was chosen.
 */
export function openWebLink(url: string, system = false): void {
  const choice = useSettings.getState().linkOpen
  if (system || choice === 'system') {
    void window.sophon.openExternal(url)
  } else if (choice === 'sophon') {
    if (!openBeside(url)) void window.sophon.openExternal(url)
  } else {
    openDialog({ kind: 'openLink', url })
  }
}

function OpenLinkDialog({ url }: { url: string }) {
  const choose = (to: LinkOpen) => {
    closeDialog()
    updateSettings({ linkOpen: to })
    openWebLink(url)
  }
  return (
    <Sheet title={t('Where should links open?')}>
      <p className="text-[14px] leading-5 text-muted-foreground">
        {t('Links in replies can open beside the conversation, or in your default browser. You can change this in Settings.')}
      </p>
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={() => choose('system')}>
          {t('Default browser')}
        </Button>
        <Button onClick={() => choose('sophon')}>{t('In Sophon')}</Button>
      </div>
    </Sheet>
  )
}

// ---------------------------------------------------------------------------
// An update

function UpdateDialog() {
  const [state, setState] = useState<Awaited<ReturnType<typeof window.sophon.updates.state>> | null>(null)
  const [current, setCurrent] = useState('')
  const [installing, setInstalling] = useState(false)
  useEffect(() => {
    void window.sophon.updates.state().then(setState)
    void window.sophon.appInfo().then((a) => setCurrent(a.version))
    return window.sophon.updates.onState(setState)
  }, [])
  const version = state && 'version' in state ? state.version : ''
  const notes = state?.status === 'ready' ? (state.notes ?? '') : ''
  const failed = state?.status === 'error' ? state.message : null
  const canInstall = state?.status === 'ready'
  const label = !canInstall && !failed ? t('Download') : installing ? t('Installing…') : failed ? t('Retry') : t('Restart to update')
  const press = () => {
    if (canInstall) {
      setInstalling(true)
      window.sophon.updates.install()
    } else if (failed) {
      void window.sophon.updates.check()
    } else {
      void window.sophon.openExternal('https://github.com/caoxing9/sophon/releases/latest')
    }
  }
  return (
    <Dialog open onOpenChange={(o) => !o && closeDialog()}>
      <DialogContent className="flex max-h-[86vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-none" style={{ width: 'min(620px, 92vw)' }}>
        <div className="flex items-baseline gap-3 border-b px-6 pt-6 pb-4">
          <DialogTitle className="text-[17px] font-semibold">{tf('Update to {}', `v${version}`)}</DialogTitle>
          <DialogDescription className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground">{tf('Changes since {}', `v${current}`)}</DialogDescription>
        </div>
        <div className="scroll-thin min-h-0 shrink overflow-y-auto px-6 pt-4 pb-6">
          <div className="flex flex-col gap-1">
            <div className="font-mono text-[13px] font-semibold text-muted-foreground">v{version}</div>
            {notes.trim() ? <Markdown text={notes} className="selectable text-[14px] leading-[22px]" /> : <p className="text-[14px] leading-[22px]">{t('No notes for this release')}</p>}
          </div>
        </div>
        <div className="flex items-center justify-end gap-2 border-t px-6 py-4">
          {failed && <span className="line-clamp-2 flex-1 text-[13px] text-destructive">{failed}</span>}
          <Button variant="ghost" onClick={closeDialog}>
            {t('Later')}
          </Button>
          <Button onClick={press}>
            {canInstall || failed ? <RotateCw /> : <ExternalLink />}
            {label}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Labels

export const LABEL_COLORS = ['violet', 'sky', 'emerald', 'orange', 'pink', 'indigo', 'teal', 'red', 'amber', 'blue'] as const
const TONES: Record<string, string> = {
  sky: '#0ea5e9',
  emerald: '#10b981',
  orange: '#f97316',
  pink: '#ec4899',
  indigo: '#6366f1',
  teal: '#14b8a6',
  red: '#ef4444',
  amber: '#f59e0b',
  blue: '#3b82f6',
  violet: '#8b5cf6',
}
export const labelTone = (color: string): string => TONES[color] ?? TONES.violet

function LabelsDialog({ workspaceId }: { workspaceId: string }) {
  const assigned = useApp((s) => s.workspaces[workspaceId]?.labels) ?? []
  const [catalog, setCatalog] = useState<[string, string][]>([])
  const [name, setName] = useState('')
  const [color, setColor] = useState('violet')
  const load = () =>
    client
      .request('workspace.label.list.request', {})
      .then((p) => {
        const list = Array.isArray(p.labels) ? (p.labels as Record<string, unknown>[]) : []
        setCatalog(list.filter((l) => typeof l.name === 'string').map((l) => [l.name as string, typeof l.color === 'string' ? l.color : 'violet']))
      })
      .catch(() => {})
  useEffect(() => {
    void load()
  }, [])
  const set = (label: string, c: string, on: boolean) => {
    // Shown at once; the service's workspace update agrees.
    useApp.setState((s) => {
      const w = s.workspaces[workspaceId]
      if (!w) return s
      const labels = (w.labels ?? []).filter((l) => l !== label)
      return { workspaces: { ...s.workspaces, [workspaceId]: { ...w, labels: on ? [...labels, label] : labels } } }
    })
    client
      .request('workspace.label.assignment.set.request', { workspaceId, label: { name: label, color: c }, assigned: on })
      .then(() => load())
      .catch(failed('Could not label the workspace'))
  }
  return (
    <Sheet title={t('Labels')}>
      {catalog.length === 0 ? (
        <Hint>{t('No labels yet; create one below')}</Hint>
      ) : (
        <div className="flex flex-wrap gap-2">
          {catalog.map(([n, c]) => {
            const on = assigned.includes(n)
            return (
              <button
                key={n}
                type="button"
                aria-pressed={on}
                onClick={() => set(n, c, !on)}
                className={cn(
                  'flex h-7 items-center gap-1.5 rounded-full border px-3 text-[13px] transition-colors',
                  on ? 'border-foreground/30 bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent/60',
                )}
              >
                {on && <Check className="size-3.5" />}
                {n}
                <span className="size-2 rounded-full" style={{ background: labelTone(c) }} />
              </button>
            )
          })}
        </div>
      )}
      <div className="text-[12px] font-medium text-muted-foreground">{t('New label')}</div>
      <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={t('Label name')} />
      <div className="flex gap-1.5">
        {LABEL_COLORS.map((c) => (
          <button
            key={c}
            type="button"
            aria-label={c}
            onClick={() => setColor(c)}
            className="size-5 rounded-full border-2 hover:opacity-70"
            style={{ background: labelTone(c), borderColor: color === c ? 'var(--foreground)' : labelTone(c) }}
          />
        ))}
      </div>
      <Actions>
        <Button
          disabled={!name.trim()}
          onClick={() => {
            set(name.trim(), color, true)
            setName('')
          }}
        >
          <Plus />
          {t('Add label')}
        </Button>
      </Actions>
    </Sheet>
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

function ImportRow({ p, label, nested, on, onChange }: { p: ImportProject; label?: string; nested: boolean; on: boolean; onChange: (on: boolean) => void }) {
  return (
    <div
      role="button"
      tabIndex={-1}
      onClick={() => onChange(!on)}
      className={cn('flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent/60', nested && 'pl-8')}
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
        <span className="text-[11.5px] text-muted-foreground">{plural(p.sessions.length, '1 conversation', '{} conversations')}</span>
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
        <button type="button" onClick={() => setOpen(!open)} className="flex min-w-0 flex-1 items-center gap-1 text-left">
          <ChevronRight className={cn('size-[13px] shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{label}</span>
          <span className="text-[11.5px] text-muted-foreground">{plural(members.length, '1 folder', '{} folders')}</span>
        </button>
      </div>
      {open &&
        members.map((p) => <ImportRow key={p.path} p={p} nested on={selected.has(p.path)} onChange={(on) => set([p.path], on)} />)}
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
  const selected = useMemo(() => picked ?? (found ? importDefaults(found, knownPaths) : new Set<string>()), [picked, found, knownPaths])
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
  else if (found.length === 0) body = <Hint>{t('Nothing to import: every conversation of Claude Code and Codex here is in Sophon')}</Hint>
  else {
    const total = found.length
    const count = found.filter((p) => selected.has(p.path)).length
    const { groups, other } = importGroups(found)
    body = (
      <div className="flex min-h-0 flex-col gap-2">
        <div className="flex items-center gap-3 py-1">
          <Checkbox checked={count > 0} onCheckedChange={(c) => set(found.map((p) => p.path), c === true)} />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-[13px] font-medium">
              {count === 0 ? t('Import projects and their conversations') : tf('Import {} projects and their conversations', count)}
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
              <span className="flex-1 text-[11.5px] text-muted-foreground">{tf('{} of {} selected', count, total)}</span>
              <Button variant="ghost" size="sm" disabled={count === total} onClick={() => set(found.map((p) => p.path), true)}>
                {t('Select all')}
              </Button>
              <Button variant="ghost" size="sm" disabled={count === 0} onClick={() => set(found.map((p) => p.path), false)}>
                {t('Select none')}
              </Button>
            </div>
            <div className="scroll-thin flex max-h-[360px] flex-col gap-0.5 overflow-y-auto pr-2">
              {groups.map(([label, members]) =>
                members.length === 1 ? (
                  <ImportRow key={members[0].path} p={members[0]} label={label} nested={false} on={selected.has(members[0].path)} onChange={(on) => set([members[0].path], on)} />
                ) : (
                  <ImportGroup key={label + members[0].path} label={label} members={members} open selected={selected} set={set} />
                ),
              )}
              {other.length > 0 && <ImportGroup label={t('Other folders')} members={other} open={false} selected={selected} set={set} />}
            </div>
          </div>
        )}
      </div>
    )
  }

  return (
    <Sheet title={t('Import projects')} width={640}>
      <Hint>{t('The folders your Claude Code and Codex conversations ran in, as projects, with their conversations')}</Hint>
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
export function RenameSheet({ title, current, onSave, onClose = closeDialog }: { title: string; current: string; onSave: (v: string) => void; onClose?: () => void }) {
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
    case 'report':
      return <ReportIssueDialog />
    case 'openLink':
      return <OpenLinkDialog url={dialog.url} />
    case 'update':
      return <UpdateDialog />
    case 'labels':
      return <LabelsDialog workspaceId={dialog.workspaceId} />
    case 'importProjects':
      return <ImportProjectsDialog />
    case 'renameProject':
      return <RenameSheet title={t('Rename project')} current={dialog.name} onSave={(v) => renameProject(dialog.id, v)} />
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

