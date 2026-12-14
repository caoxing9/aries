// Settings › Memory: what every agent remembers of the user and their
// projects (the service's `memory.rs`), one store whatever the provider.
// Agents save to it through their `aries_memory` tools; here the user
// reads, changes, pins, retires and deletes it, keeps what a worker
// suggested, and sees what Claude Code keeps in its own memory of each
// project, which the other agents are given too.

import {
  Brain,
  Check,
  ChevronRight,
  FolderOpen,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RotateCcw,
  Trash2,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Badge, Confirm, Empty, ErrorLine, Modal, SearchField, Spinner, Switch, Textarea } from '@/components/blocks'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { isZh, t, tf } from '@/i18n'
import { revealLabel } from '@/lib/reveal'
import { cn } from '@/lib/utils'
import { client, failed, notify } from '@/store/app'
import { ProviderMark } from '../ProviderMark'
import { SCard, SRow, SSection } from './settingsKit'
import { configAt, setConfig, usePages } from './store'

export interface MemoryItem {
  id: string
  text: string
  kind: string
  /** The project's key; null for the user's own, in every project. */
  project: string | null
  projectLabel: string | null
  status: 'active' | 'candidate' | 'archived'
  pinned: boolean
  origin: 'user' | 'agent'
  edited: boolean
  provider: string
  model: string
  agentId: string
  conversation: string
  created: number
  updated: number
}

interface ClaudeNotes {
  project: string
  projectLabel: string
  notes: { name: string; description: string; text: string; path: string }[]
}

interface Listed {
  enabled: boolean
  readsClaude: boolean
  folder: string
  memories: MemoryItem[]
  projects: { key: string; label: string }[]
  claude: ClaudeNotes[]
}

const KINDS: [string, string][] = [
  ['preference', 'Preference'],
  ['rule', 'Rule'],
  ['fact', 'Fact'],
  ['procedure', 'How-to'],
  ['reference', 'Reference'],
]

const kindLabel = (kind: string): string => t(KINDS.find(([id]) => id === kind)?.[1] ?? 'Fact')

/** The user's own: everywhere. */
const USER = ''

const day = (ms: number): string =>
  ms ? new Date(ms).toLocaleDateString(isZh() ? 'zh-CN' : 'en-US', { month: 'short', day: 'numeric' }) : ''

/** Those a search, a scope and a status leave. */
export function filterMemories(all: MemoryItem[], query: string, scope: string | 'all', status: string): MemoryItem[] {
  const needle = query.trim().toLowerCase()
  return all.filter(
    (m) =>
      m.status === status &&
      (scope === 'all' || (m.project ?? USER) === scope) &&
      (!needle || m.text.toLowerCase().includes(needle)),
  )
}

function MemoryRow({
  memory,
  onEdit,
  onSet,
  onRemove,
}: {
  memory: MemoryItem
  onEdit: () => void
  onSet: (change: { status?: string; pinned?: boolean }) => void
  onRemove: () => void
}) {
  const by =
    memory.origin === 'user' ? t('You') : [memory.provider, memory.model].filter(Boolean).join(' · ') || t('An agent')
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onEdit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          onEdit()
        }
      }}
      className="group relative flex cursor-pointer items-start gap-3 border-b border-border/50 py-2.5 pr-4 pl-4 transition-colors last:border-b-0 hover:bg-accent/50 focus-visible:bg-accent/50 focus-visible:outline-none"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="line-clamp-3 text-[13px] leading-5 whitespace-pre-wrap">{memory.text}</p>
        <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-muted-foreground">
          {memory.pinned && <Pin className="size-3 text-primary" aria-label={t('Pinned')} />}
          <Badge tone={memory.project ? 'muted' : 'primary'}>
            {memory.project ? (memory.projectLabel ?? memory.project) : t('Every project')}
          </Badge>
          <Badge>{kindLabel(memory.kind)}</Badge>
          <span className="flex items-center gap-1" title={memory.conversation || undefined}>
            {memory.origin === 'agent' && memory.provider && <ProviderMark family={memory.provider} size={12} />}
            {by}
          </span>
          <span className="tabular-nums">· {day(memory.updated)}</span>
        </div>
      </div>
      <div
        className="flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 has-[[data-state=open]]:opacity-100"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        {memory.status === 'candidate' && (
          <Button size="sm" variant="secondary" className="h-7" onClick={() => onSet({ status: 'active' })}>
            <Check />
            {t('Keep')}
          </Button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="icon" variant="ghost" className="size-7" aria-label={t('Actions')}>
              <MoreHorizontal className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={onEdit}>
              <Pencil />
              {t('Edit…')}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onSet({ pinned: !memory.pinned })}>
              {memory.pinned ? <PinOff /> : <Pin />}
              {memory.pinned ? t('Unpin') : t('Pin: always given, never changed by an agent')}
            </DropdownMenuItem>
            {memory.status === 'archived' ? (
              <DropdownMenuItem onSelect={() => onSet({ status: 'active' })}>
                <RotateCcw />
                {t('Restore')}
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem onSelect={() => onSet({ status: 'archived' })}>
                <RotateCcw />
                {memory.status === 'candidate' ? t('Dismiss') : t('Retire')}
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={onRemove}>
              <Trash2 />
              {t('Delete…')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  )
}

function MemoryEditor({
  editing,
  projects,
  onClose,
  onSaved,
}: {
  /** The memory changed, a new one's defaults, or null when closed. */
  editing: Partial<MemoryItem> | null
  projects: { key: string; label: string }[]
  onClose: () => void
  onSaved: (listed: Listed) => void
}) {
  const [text, setText] = useState('')
  const [scope, setScope] = useState(USER)
  const [kind, setKind] = useState('preference')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!editing) return
    setText(editing.text ?? '')
    setScope(editing.project ?? USER)
    setKind(editing.kind ?? 'preference')
  }, [editing])
  const scopes = [{ key: USER, label: t('Every project (about you)') }, ...projects]
  if (editing?.project && !projects.some((p) => p.key === editing.project))
    scopes.push({ key: editing.project, label: editing.projectLabel ?? editing.project })
  const save = (): void => {
    setBusy(true)
    client
      .request('memory/save', { id: editing?.id, text, project: scope || null, kind }, 15_000)
      .then((p) => {
        onSaved(p as unknown as Listed)
        onClose()
      })
      .catch(failed(t('Could not save the memory')))
      .finally(() => setBusy(false))
  }
  return (
    <Modal
      open={editing !== null}
      onOpenChange={(o) => !o && onClose()}
      width={560}
      title={editing?.id ? t('Edit memory') : t('New memory')}
      about={t('One thing to remember, in a sentence or two. Every agent is given it from its next conversation.')}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('Cancel')}
          </Button>
          <Button disabled={busy || !text.trim()} onClick={save}>
            {busy && <Spinner className="size-3.5" />}
            {t('Save')}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 pb-3">
        <Textarea
          autoFocus
          value={text}
          maxLength={2000}
          rows={4}
          onChange={(e) => setText(e.target.value)}
          placeholder={t('e.g. Reply in Chinese; code and commits stay in English')}
        />
        <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
          <span className="text-muted-foreground">{t('For')}</span>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="secondary" className="h-7 max-w-[260px]">
                <span className="truncate">{scopes.find((s) => s.key === scope)?.label}</span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="max-h-[320px] overflow-y-auto">
              <DropdownMenuRadioGroup value={scope} onValueChange={setScope}>
                {scopes.map((s) => (
                  <DropdownMenuRadioItem key={s.key || 'user'} value={s.key}>
                    {s.label}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <span className="ml-2 text-muted-foreground">{t('Kind')}</span>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="secondary" className="h-7">
                {kindLabel(kind)}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuRadioGroup value={kind} onValueChange={setKind}>
                {KINDS.map(([id, label]) => (
                  <DropdownMenuRadioItem key={id} value={id}>
                    {t(label)}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
    </Modal>
  )
}

/** What Claude Code keeps in its own memory of each project: read here, changed in Claude Code. */
function ClaudeMemory({ projects }: { projects: ClaudeNotes[] }) {
  const [open, setOpen] = useState<string | null>(null)
  if (projects.length === 0) return null
  return (
    <SSection title={t("Claude Code's own memory")}>
      <SCard>
        {projects.map((p) => (
          <div key={p.project} className="border-b border-border/50 last:border-b-0">
            <button
              type="button"
              aria-expanded={open === p.project}
              onClick={() => setOpen(open === p.project ? null : p.project)}
              className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-[13px] hover:bg-accent/40"
            >
              <ChevronRight className={cn('size-3.5 transition-transform', open === p.project && 'rotate-90')} />
              <ProviderMark family="claude" size={13} />
              <span className="flex-1 truncate">{p.projectLabel}</span>
              <span className="text-[11.5px] text-muted-foreground tabular-nums">
                {p.notes.length === 1 ? t('1 memory') : tf('{} memories', p.notes.length)}
              </span>
            </button>
            {open === p.project &&
              p.notes.map((n) => (
                <div key={n.path} className="group flex items-start gap-2 border-t border-border/40 py-2 pr-3 pl-10">
                  <div className="min-w-0 flex-1">
                    <div className="text-[12.5px] font-medium">{n.description || n.name}</div>
                    <p className="line-clamp-3 text-[12px] leading-5 whitespace-pre-wrap text-muted-foreground">
                      {n.text}
                    </p>
                  </div>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="size-7 opacity-0 group-hover:opacity-100"
                    title={revealLabel()}
                    aria-label={revealLabel()}
                    onClick={() => void window.aries.revealPath(n.path)}
                  >
                    <FolderOpen className="size-3.5" />
                  </Button>
                </div>
              ))}
          </div>
        ))}
      </SCard>
    </SSection>
  )
}

export function MemorySection() {
  const config = usePages((s) => s.config)
  const rawEnabled = config ? configAt(config, '/memory/enabled') : undefined
  const enabled = typeof rawEnabled === 'boolean' ? rawEnabled : true
  const rawClaude = config ? configAt(config, '/memory/claude') : undefined
  const readsClaude = typeof rawClaude === 'boolean' ? rawClaude : true
  const [listed, setListed] = useState<Listed | null>(null)
  const [error, setError] = useState<string>()
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<string>('all')
  const [status, setStatus] = useState<'active' | 'candidate' | 'archived'>('active')
  const [editing, setEditing] = useState<Partial<MemoryItem> | null>(null)
  const [removing, setRemoving] = useState<MemoryItem | null>(null)
  const load = (): void => {
    setError(undefined)
    client
      .request('memory/list', {}, 30_000)
      .then((p) => setListed(p as unknown as Listed))
      .catch((e: Error) => setError(e.message))
  }
  useEffect(() => {
    load()
    // What agents saved meanwhile shows when the window is back in front.
    const again = (): void => {
      if (document.visibilityState === 'visible') load()
    }
    window.addEventListener('focus', again)
    document.addEventListener('visibilitychange', again)
    return () => {
      window.removeEventListener('focus', again)
      document.removeEventListener('visibilitychange', again)
    }
  }, [])
  const memories = useMemo(() => listed?.memories ?? [], [listed])
  const counts = useMemo(
    () => ({
      active: memories.filter((m) => m.status === 'active').length,
      candidate: memories.filter((m) => m.status === 'candidate').length,
      archived: memories.filter((m) => m.status === 'archived').length,
    }),
    [memories],
  )
  const shown = useMemo(() => filterMemories(memories, query, scope, status), [memories, query, scope, status])
  const set = (ids: string[], change: { status?: string; pinned?: boolean }): void => {
    client
      .request('memory/set', { ids, ...change }, 15_000)
      .then((p) => setListed(p as unknown as Listed))
      .catch(failed(t('Could not change the memory')))
  }
  const remove = (memory: MemoryItem): void => {
    client
      .request('memory/remove', { ids: [memory.id] }, 15_000)
      .then((p) => {
        setListed(p as unknown as Listed)
        setRemoving(null)
        notify(t('Memory deleted'))
      })
      .catch(failed(t('Could not delete the memory')))
  }
  // Scopes with memories in them, the user's own first.
  const scopes = useMemo(() => {
    const seen = new Map<string, string>()
    for (const m of memories) if (m.project) seen.set(m.project, m.projectLabel ?? m.project)
    return [...seen.entries()].sort((a, b) => a[1].localeCompare(b[1]))
  }, [memories])
  const scopeLabel =
    scope === 'all' ? t('All') : scope === USER ? t('Every project') : (scopes.find(([k]) => k === scope)?.[1] ?? scope)
  return (
    <>
      <SCard>
        <SRow
          id="memory-enabled"
          title={t('Shared memory')}
          hint={t(
            'Every agent, Claude Code, Codex, Gemini, Antigravity or Grok, is given what is remembered of you and its project, and can search and add to it.',
          )}
        >
          <Switch
            checked={enabled}
            onCheckedChange={(on) => void setConfig('/memory/enabled', on).then(load)}
            aria-label={t('Shared memory')}
          />
        </SRow>
        <SRow
          id="memory-claude"
          title={t("Share Claude Code's own memory")}
          hint={t(
            "The other agents are also given what Claude Code remembers of the project; Claude Code's files are only read.",
          )}
        >
          <Switch
            checked={readsClaude}
            disabled={!enabled}
            onCheckedChange={(on) => void setConfig('/memory/claude', on).then(load)}
            aria-label={t("Share Claude Code's own memory")}
          />
        </SRow>
      </SCard>
      {error ? (
        <ErrorLine message={error} onRetry={load} />
      ) : !listed ? (
        <SCard>
          <div className="flex p-4">
            <Spinner />
          </div>
        </SCard>
      ) : (
        <>
          <div className="flex items-center gap-2">
            <SearchField value={query} onChange={setQuery} placeholder={t('Search memories')} className="flex-1" />
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="sm" variant={scope === 'all' ? 'ghost' : 'secondary'} className="h-8 max-w-[200px]">
                  <span className="truncate">{scopeLabel}</span>
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="max-h-[360px] overflow-y-auto">
                <DropdownMenuLabel>{t('Remembered for')}</DropdownMenuLabel>
                <DropdownMenuRadioGroup value={scope} onValueChange={setScope}>
                  <DropdownMenuRadioItem value="all">{t('All')}</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value={USER}>{t('Every project')}</DropdownMenuRadioItem>
                  {scopes.map(([key, label]) => (
                    <DropdownMenuRadioItem key={key} value={key}>
                      {label}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button size="sm" className="h-8" onClick={() => setEditing({ project: null, kind: 'preference' })}>
              <Plus />
              {t('Add')}
            </Button>
          </div>
          <div className="flex items-center gap-1 text-[12.5px]">
            {(
              [
                ['active', t('In use'), counts.active],
                ['candidate', t('To review'), counts.candidate],
                ['archived', t('Retired'), counts.archived],
              ] as const
            ).map(([id, label, n]) => (
              <Button
                key={id}
                size="sm"
                variant={status === id ? 'secondary' : 'ghost'}
                className="h-7"
                onClick={() => setStatus(id)}
              >
                {label}
                <span
                  className={cn('tabular-nums', id === 'candidate' && n > 0 ? 'text-warning' : 'text-muted-foreground')}
                >
                  {n}
                </span>
              </Button>
            ))}
            {status === 'candidate' && counts.candidate > 0 && (
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto h-7"
                onClick={() =>
                  set(
                    memories.filter((m) => m.status === 'candidate').map((m) => m.id),
                    { status: 'active' },
                  )
                }
              >
                <Check />
                {t('Keep them all')}
              </Button>
            )}
          </div>
          <SCard id="setting-memory-list">
            {memories.length === 0 ? (
              <div className="p-4">
                <Empty icon={<Brain />} title={t('Nothing remembered yet')}>
                  {t('Tell any agent "remember that …", or add one here.')}
                </Empty>
              </div>
            ) : shown.length === 0 ? (
              <div className="py-8 text-center text-[12.5px] text-muted-foreground">
                {status === 'candidate'
                  ? t('Nothing waits for you: what workers suggest remembering shows here')
                  : t('No memories match')}
              </div>
            ) : (
              shown.map((m) => (
                <MemoryRow
                  key={m.id}
                  memory={m}
                  onEdit={() => setEditing(m)}
                  onSet={(change) => set([m.id], change)}
                  onRemove={() => setRemoving(m)}
                />
              ))
            )}
          </SCard>
          {listed.readsClaude && <ClaudeMemory projects={listed.claude} />}
          <p className="flex items-center gap-1 px-1 text-[12px] leading-snug text-muted-foreground">
            <span>
              {t(
                'Each memory is a file you can also change by hand; one you wrote, changed or pinned is never changed by an agent. Secrets are never kept.',
              )}
            </span>
            <Button
              size="sm"
              variant="link"
              className="h-auto px-1 text-[12px]"
              onClick={() => void window.aries.revealPath(listed.folder)}
            >
              {revealLabel()}
            </Button>
          </p>
        </>
      )}
      <MemoryEditor
        editing={editing}
        projects={listed?.projects ?? []}
        onClose={() => setEditing(null)}
        onSaved={setListed}
      />
      <Confirm
        open={removing !== null}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={t('Delete this memory?')}
        about={t(
          'No agent will be given it from its next conversation. Its file is moved to the trash folder of memory.',
        )}
        confirm={t('Delete')}
        onConfirm={() => removing && remove(removing)}
      />
    </>
  )
}
