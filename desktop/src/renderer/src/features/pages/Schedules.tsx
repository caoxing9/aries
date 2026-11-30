// Automations: conversations (or commands) the service starts on its own,
// on a schedule. A list on the left; on the right the ones to begin from,
// a new one being written, or one opened with its settings and its runs.

import {
  Bug,
  CalendarClock,
  ClipboardList,
  FlaskConical,
  FolderGit2,
  GitBranch,
  HardDrive,
  HeartPulse,
  MoreHorizontal,
  PackageSearch,
  Pause,
  Play,
  Plus,
  ScrollText,
  SquarePen,
  Trash2,
  Zap,
} from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { create } from 'zustand'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Picker } from '@/components/picker'
import { agentOf, folderName } from '@/lib/model'
import { registerCommands, registerPage } from '@/lib/registry'
import { cn, tildify } from '@/lib/utils'
import { client, failed, notify, type NewAgentChoice, onConnected, showPage, useApp } from '@/store/app'
import { DraftPickers, initialChoice } from '../agent/pickers'
import { cadenceJson, DAY_NAMES, daily, describe, every, formatTime, localZone, parseTime, picked, valid, weekly } from './cadence'
import { openFromHistory } from './History'
import { rank } from './match'
import { runOf, type Schedule, type ScheduleRun, scheduleOf, took } from './records'
import { Badge, Card, Confirm, Dot, Empty, ErrorLine, Input, Loading, SearchField, Segmented, Spinner, Switch, Textarea } from '@/components/blocks'

type Json = Record<string, unknown>

// ---------------------------------------------------------------------------
// State

interface SchedulesState {
  list: Schedule[] | null
  error?: string
  /** The runs of the schedules opened, by schedule id. */
  runs: Record<string, ScheduleRun[] | 'loading'>
  /** What the right side shows: the gallery, a new one from a template, or one of the list. */
  pane: { kind: 'gallery' } | { kind: 'new'; template: Template } | { kind: 'edit'; id: string }
}

const useSchedules = create<SchedulesState>(() => ({ list: null, runs: {}, pane: { kind: 'gallery' } }))
const set = useSchedules.setState

export async function loadSchedules(): Promise<void> {
  try {
    const payload = await client.request('schedule/list')
    const list = (Array.isArray(payload.schedules) ? payload.schedules : []).map(scheduleOf).filter((s): s is Schedule => !!s)
    set({ list, error: undefined })
  } catch (error) {
    set({ error: (error as Error).message })
  }
}

async function loadRuns(id: string): Promise<void> {
  set((s) => ({ runs: { ...s.runs, [id]: s.runs[id] ?? 'loading' } }))
  try {
    const payload = await client.request('schedule/logs', { scheduleId: id })
    const runs = (Array.isArray(payload.runs) ? payload.runs : []).map(runOf).filter((r): r is ScheduleRun => !!r)
    set((s) => ({ runs: { ...s.runs, [id]: runs } }))
  } catch (error) {
    set((s) => {
      const { [id]: _gone, ...runs } = s.runs
      return { runs }
    })
    failed('Could not load the runs')(error)
  }
}

const WORDS: Record<string, [string, string]> = {
  pause: ['Paused', 'Could not pause'],
  resume: ['Resumed', 'Could not resume'],
  'run-once': ['Started', 'Could not start it'],
  delete: ['Deleted', 'Could not delete it'],
}

async function scheduleOp(id: string, op: 'pause' | 'resume' | 'run-once' | 'delete'): Promise<void> {
  try {
    await client.request(`schedule/${op}`, { scheduleId: id }, op === 'run-once' ? 60_000 : 30_000)
    if (op === 'delete') set((s) => ({ pane: s.pane.kind === 'edit' && s.pane.id === id ? { kind: 'gallery' } : s.pane }))
    if (op === 'run-once' || op === 'delete') notify(WORDS[op][0])
    if (op === 'run-once') setTimeout(() => void loadRuns(id), 800)
  } catch (error) {
    failed(WORDS[op][1])(error)
  }
  void loadSchedules()
}

onConnected(() => {
  if (useSchedules.getState().list) void loadSchedules()
})

// ---------------------------------------------------------------------------
// The ones to begin from

interface Template {
  title: string
  about: string
  prompt: string
  /** A cron expression or `every:<ms>`; empty for one written from nothing. */
  cadence: string
  icon: ReactNode
  review: boolean
}

const SCRATCH: Template = { title: '', about: '', prompt: '', cadence: '0 9 * * 1-5', icon: <SquarePen />, review: false }

const TEMPLATES: Template[] = [
  {
    title: 'Find bugs in recent commits',
    about: 'Reads what was committed since the last working day and reports what would break',
    prompt:
      'Read the commits on the default branch since the last working day (`git log --since`), and look for bugs that would break things: wrong logic, data loss, security holes, missed edge cases. For each, say the file and line, why it is wrong, and how to fix it. Do not change any files. If nothing is wrong, say so in one line.',
    cadence: '0 9 * * 1-5',
    icon: <Bug />,
    review: true,
  },
  {
    title: 'Add tests for risky changes',
    about: 'Finds recent logic without tests and writes them on a branch of its own',
    prompt:
      'Look at the changes of the last few days and find logic that matters and has no test. Write focused tests for the riskiest of it, run them, and leave them on a new branch with a summary of what each covers. Do not change the code under test.',
    cadence: '0 11 * * 1-5',
    icon: <FlaskConical />,
    review: true,
  },
  {
    title: 'Audit dependencies',
    about: 'Checks for known vulnerabilities and long-outdated packages once a week',
    prompt:
      "Audit this project's dependencies with the package manager's own audit command. List the known vulnerabilities by severity with the version that fixes each, and the packages more than a major version behind. Do not upgrade anything: only report.",
    cadence: '30 9 * * 1',
    icon: <PackageSearch />,
    review: false,
  },
  {
    title: 'Weekly changelog',
    about: 'Writes up what changed this week, in words a user would read',
    prompt:
      "Read this week's merged changes (`git log --since='7 days ago'`) and write a changelog a user would read: what is new, what was fixed, what changed in behavior. Leave out refactors and chores. Do not change any files: answer with the text.",
    cadence: '0 16 * * 5',
    icon: <ScrollText />,
    review: false,
  },
  {
    title: 'Repository health check',
    about: 'Stale branches, failing checks and what has sat unreviewed',
    prompt:
      "Check this repository's health: branches merged or untouched for a month, open pull requests waiting more than a week, and whether the default branch's latest checks pass (`gh`). Report each as a short list. Do not delete or change anything.",
    cadence: '0 9 * * 1',
    icon: <HeartPulse />,
    review: false,
  },
]

function Gallery() {
  const [kind, setKind] = useState<'all' | 'review' | 'upkeep'>('all')
  const shown = TEMPLATES.filter((t) => kind === 'all' || (kind === 'review') === t.review)
  const start = (template: Template) => set({ pane: { kind: 'new', template } })
  return (
    <div className="mx-auto w-full max-w-[720px] px-8 pt-2 pb-16">
      <h1 className="font-serif text-[26px] leading-tight tracking-tight text-foreground/90">New automation</h1>
      <p className="mt-1.5 mb-5 text-[13px] text-muted-foreground">Begin from one of these, or from nothing. All of it can be changed.</p>
      <Segmented
        value={kind}
        onChange={setKind}
        className="mb-4"
        options={[
          { id: 'all', label: 'All' },
          { id: 'review', label: 'Code review' },
          { id: 'upkeep', label: 'Upkeep' },
        ]}
      />
      <div className="grid grid-cols-2 gap-3">
        <TemplateCard icon={<Plus />} title="Start from scratch" about="Write your own instructions and pick when it runs" onClick={() => start(SCRATCH)} dashed />
        {shown.map((t) => (
          <TemplateCard key={t.title} icon={t.icon} title={t.title} about={t.about} when={describe(t.cadence)} onClick={() => start(t)} />
        ))}
      </div>
    </div>
  )
}

function TemplateCard({ icon, title, about, when, onClick, dashed }: { icon: ReactNode; title: string; about: string; when?: string; onClick: () => void; dashed?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'group flex min-h-[124px] flex-col items-start gap-2 rounded-xl border p-4 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
        dashed ? 'border-dashed hover:border-foreground/25 hover:bg-accent/40' : 'bg-card hover:border-foreground/20 hover:bg-accent/30',
      )}
    >
      <span className="flex size-8 items-center justify-center rounded-lg bg-muted text-muted-foreground group-hover:text-foreground [&_svg]:size-4">{icon}</span>
      <span className="text-[13px] font-medium">{title}</span>
      <span className="line-clamp-2 text-[12px] leading-snug text-muted-foreground">{about}</span>
      {when && (
        <span className="mt-auto flex items-center gap-1 pt-1 text-[11.5px] text-muted-foreground">
          <CalendarClock className="size-3" />
          {when}
        </span>
      )}
    </button>
  )
}

// ---------------------------------------------------------------------------
// When it runs

type Repeat = 'every' | 'daily' | 'weekly' | 'custom' | 'manual'

interface WhenForm {
  repeat: Repeat
  count: string
  unit: 1 | 60 | 1440
  time: string
  days: number[]
  custom: string
}

function whenFormOf(expression: string, timed = true): WhenForm {
  const base: WhenForm = { repeat: 'daily', count: '1', unit: 60, time: '9:00', days: [1, 2, 3, 4, 5], custom: expression }
  if (!timed) return { ...base, repeat: 'manual' }
  const p = picked(expression)
  switch (p.kind) {
    case 'every':
      return { ...base, repeat: 'every', count: String(p.count), unit: p.unit }
    case 'daily':
      return { ...base, repeat: 'daily', time: formatTime(p.time) }
    case 'weekly':
      return { ...base, repeat: 'weekly', time: formatTime(p.time), days: p.days }
    default:
      return { ...base, repeat: 'custom' }
  }
}

/** The expression the form says (`null` for "only when run by hand"), or why it says none. */
function expressionOf(f: WhenForm): { expression: string | null } | { problem: string } {
  if (f.repeat === 'manual') return { expression: null }
  if (f.repeat === 'custom') return valid(f.custom) ? { expression: f.custom.trim() } : { problem: 'Five fields: minute, hour, day, month, weekday' }
  if (f.repeat === 'every') {
    const n = Number(f.count)
    return Number.isInteger(n) && n > 0 ? { expression: every(n * f.unit) } : { problem: 'Type a number, like 45' }
  }
  const time = parseTime(f.time)
  if (!time) return { problem: 'Type a time, like 9:30 or 18:00' }
  if (f.repeat === 'daily') return { expression: daily(time) }
  const cron = weekly(f.days, time)
  return cron ? { expression: cron } : { problem: 'Pick at least one day' }
}

function WhenEditor({ value, onChange }: { value: WhenForm; onChange: (f: WhenForm) => void }) {
  const result = expressionOf(value)
  const lead = (s: string) => <span className="text-[12.5px] text-muted-foreground">{s}</span>
  return (
    <div className="flex flex-col gap-3 px-4 py-3.5">
      <Segmented<Repeat>
        value={value.repeat}
        onChange={(repeat) => onChange({ ...value, repeat })}
        options={[
          { id: 'every', label: 'Every so often' },
          { id: 'daily', label: 'Every day' },
          { id: 'weekly', label: 'Every week' },
          { id: 'custom', label: 'Cron' },
          { id: 'manual', label: 'By hand' },
        ]}
      />
      {value.repeat === 'every' && (
        <div className="flex items-center gap-2">
          {lead('Every')}
          <Input className="w-16 text-center tabular-nums" value={value.count} onChange={(e) => onChange({ ...value, count: e.target.value.replace(/\D/g, '') })} />
          <Segmented<1 | 60 | 1440>
            value={value.unit}
            onChange={(unit) => onChange({ ...value, unit })}
            options={[
              { id: 1, label: 'Minutes' },
              { id: 60, label: 'Hours' },
              { id: 1440, label: 'Days' },
            ]}
          />
        </div>
      )}
      {value.repeat === 'weekly' && (
        <div className="flex items-center gap-1">
          {[1, 2, 3, 4, 5, 6, 0].map((d) => {
            const on = value.days.includes(d)
            return (
              <button
                key={d}
                type="button"
                aria-pressed={on}
                onClick={() => onChange({ ...value, days: on ? value.days.filter((x) => x !== d) : [...value.days, d] })}
                className={cn(
                  'h-7 w-10 rounded-md border text-[12px] outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
                  on ? 'border-primary/50 bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-accent',
                )}
              >
                {DAY_NAMES[d]}
              </button>
            )
          })}
        </div>
      )}
      {(value.repeat === 'daily' || value.repeat === 'weekly') && (
        <div className="flex items-center gap-2">
          {lead('At')}
          <Input className="w-20 tabular-nums" value={value.time} onChange={(e) => onChange({ ...value, time: e.target.value })} placeholder="9:00" />
        </div>
      )}
      {value.repeat === 'custom' && (
        <Input className="font-mono" value={value.custom} onChange={(e) => onChange({ ...value, custom: e.target.value })} placeholder="Cron expression, e.g. 0 9 * * 1-5" />
      )}
      <p className={cn('text-[12px]', 'problem' in result ? 'text-warning' : 'text-muted-foreground')}>
        {'problem' in result
          ? result.problem
          : result.expression === null
            ? 'Runs only when you press Run now'
            : `Runs: ${describe(result.expression)}${result.expression.startsWith('every:') ? ', counted from when it is saved' : ''}`}
      </p>
    </div>
  )
}

// ---------------------------------------------------------------------------
// The editor

interface Form {
  name: string
  prompt: string
  when: WhenForm
  projectId?: string
  worktree: boolean
  choice: NewAgentChoice
  limit: string
}

function Editor({ existing, template }: { existing?: Schedule; template?: Template }) {
  const projects = useApp((s) => s.projects)
  const providers = useApp((s) => s.providers)
  const lastChoice = useApp((s) => s.lastChoice)
  const runs = useSchedules((s) => (existing ? s.runs[existing.id] : undefined))
  const projectList = useMemo(() => Object.values(projects).sort((a, b) => a.name.localeCompare(b.name)), [projects])

  const initial = (): Form => {
    if (existing) {
      const project = projectList.find((p) => p.rootPath === existing.cwd)
      return {
        name: existing.givenName,
        prompt: existing.prompt,
        when: whenFormOf(existing.expression, existing.timed),
        projectId: project?.id,
        worktree: existing.worktree,
        choice: { provider: existing.provider, model: existing.model || undefined, modeId: existing.mode || undefined },
        limit: existing.dailyLimit ? String(existing.dailyLimit) : '',
      }
    }
    return {
      name: template?.title ?? '',
      prompt: template?.prompt ?? '',
      when: whenFormOf(template?.cadence || '0 9 * * 1-5'),
      projectId: projectList[0]?.id,
      worktree: false,
      choice: initialChoice(providers, lastChoice),
      limit: '',
    }
  }
  const [form, setForm] = useState<Form>(initial)
  const [saved, setSaved] = useState(() => JSON.stringify(initial()))
  const [tab, setTab] = useState<'settings' | 'runs'>('settings')
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)

  // Another one opened: its own form.
  const key = existing?.id ?? template?.title ?? ''
  useEffect(() => {
    const f = initial()
    setForm(f)
    setSaved(JSON.stringify(f))
    setTab('settings')
  }, [key])
  useEffect(() => {
    if (!form.projectId && projectList[0]) setForm((f) => ({ ...f, projectId: projectList[0].id }))
  }, [projectList, form.projectId])
  useEffect(() => {
    if (!form.choice.provider && providers.length) setForm((f) => ({ ...f, choice: initialChoice(providers, lastChoice) }))
  }, [providers, lastChoice, form.choice.provider])
  const existingId = existing?.id
  useEffect(() => {
    if (existingId && tab === 'runs') void loadRuns(existingId)
  }, [existingId, tab])

  const patch = (p: Partial<Form>) => setForm((f) => ({ ...f, ...p }))
  const project = form.projectId ? projects[form.projectId] : undefined
  const when = expressionOf(form.when)
  const limit = form.limit.trim() ? Number(form.limit) : null
  const problem =
    'problem' in when
      ? when.problem
      : !form.prompt.trim()
        ? 'Tell the agent what to do'
        : !project && !existing?.cwd
          ? 'Pick a project'
          : !form.choice.provider
            ? 'No agent can run on this computer'
            : limit !== null && !(Number.isInteger(limit) && limit > 0)
              ? 'Runs a day: a whole number, or empty'
              : undefined
  const changed = JSON.stringify(form) !== saved

  const save = async () => {
    if (problem || 'problem' in when) return
    setSaving(true)
    const cadence = when.expression === null ? null : cadenceJson(when.expression, localZone())
    const config: Json = {
      provider: form.choice.provider,
      cwd: project?.rootPath ?? existing?.cwd ?? '',
      isolation: form.worktree && project?.kind === 'git' ? 'worktree' : 'local',
    }
    if (form.choice.model) config.model = form.choice.model
    if (form.choice.modeId) config.modeId = form.choice.modeId
    if (form.choice.thinkingId) config.thinkingOptionId = form.choice.thinkingId
    try {
      if (existing) {
        await client.request('schedule/update', {
          scheduleId: existing.id,
          name: form.name.trim() || null,
          prompt: form.prompt,
          cadence,
          dailyLimit: limit,
          newAgentConfig: config,
        })
        setSaved(JSON.stringify(form))
        notify('Saved')
      } else {
        const payload = await client.request('schedule/create', {
          prompt: form.prompt,
          ...(cadence ? { cadence } : {}),
          target: { type: 'new-agent', config },
          ...(form.name.trim() ? { name: form.name.trim() } : {}),
          ...(limit ? { dailyLimit: limit } : {}),
        })
        const made = scheduleOf(payload.schedule)
        if (made) set((s) => ({ list: [...(s.list ?? []), made], pane: { kind: 'edit', id: made.id } }))
        notify('Automation created')
      }
      void loadSchedules()
    } catch (error) {
      failed(existing ? 'Could not save the automation' : 'Could not create the automation')(error)
    } finally {
      setSaving(false)
    }
  }

  const active = existing?.status === 'active'
  return (
    <div className="mx-auto w-full max-w-[720px] px-8 pt-1 pb-16">
      <div className="mb-1 flex items-center gap-2">
        <Input
          value={form.name}
          onChange={(e) => patch({ name: e.target.value })}
          placeholder="Untitled automation"
          aria-label="Name"
          className="min-w-0 flex-1 rounded-md bg-transparent px-1 -ml-1 font-serif text-[24px] leading-tight tracking-tight text-foreground/90 outline-none placeholder:text-muted-foreground/50 hover:bg-accent/40 focus:bg-accent/40"
        />
        {existing ? (
          <>
            <Button size="sm" variant="outline" onClick={() => void scheduleOp(existing.id, 'run-once')}>
              <Play />
              Run now
            </Button>
            <Button variant="ghost" size="sm" disabled={!changed || !!problem || saving} onClick={() => void save()}>
              {saving && <Spinner className="size-3.5 text-primary-foreground" />}
              Save
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" title="More" className="text-muted-foreground">
                  <MoreHorizontal />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => void scheduleOp(existing.id, active ? 'pause' : 'resume')}>
                  {active ? <Pause /> : <Play />}
                  {active ? 'Pause' : 'Resume'}
                </DropdownMenuItem>
                <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(true)}>
                  <Trash2 />
                  Delete automation
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        ) : (
          <>
            <Button size="sm" variant="secondary" onClick={() => set({ pane: { kind: 'gallery' } })}>
              Cancel
            </Button>
            <Button variant="ghost" size="sm" disabled={!!problem || saving} title={problem} onClick={() => void save()}>
              {saving && <Spinner className="size-3.5 text-primary-foreground" />}
              Create
            </Button>
          </>
        )}
      </div>

      {existing && (
        <div className="mb-5 flex items-center gap-3 text-[12.5px] text-muted-foreground">
          <label className="flex items-center gap-2">
            <Switch checked={active} onCheckedChange={(on) => void scheduleOp(existing.id, on ? 'resume' : 'pause')} aria-label="Active" />
            {active ? 'Active' : 'Paused'}
          </label>
          <span>·</span>
          <span>
            {active && existing.nextRun ? `Next ${nearTime(existing.nextRun)}` : existing.timed ? 'Not scheduled' : 'Runs when told'}
            {existing.lastRun ? ` · last ${nearTime(existing.lastRun)}` : ''}
          </span>
          {existing.dailyLimit && (
            <>
              <span>·</span>
              <span>
                {existing.runsToday} of {existing.dailyLimit} today
              </span>
            </>
          )}
        </div>
      )}
      {!existing && <p className="mb-5 px-0.5 text-[12.5px] text-muted-foreground">A new conversation each time it runs, in the project you pick.</p>}
      {existing?.probeError && <ErrorLine message={`Its probe failed: ${existing.probeError}`} className="mb-4" />}

      {existing && (
        <div className="mb-4 flex gap-4 border-b text-[13px]">
          {(['settings', 'runs'] as const).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => setTab(t)}
              className={cn('-mb-px border-b-2 pb-2 outline-none', tab === t ? 'border-foreground text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground')}
            >
              {t === 'settings' ? 'Settings' : 'Run history'}
            </button>
          ))}
        </div>
      )}

      {tab === 'runs' && existing ? (
        <Runs runs={runs} />
      ) : (
        <>
          <Block title="Instructions">
            <Textarea
              value={form.prompt}
              onChange={(e) => patch({ prompt: e.target.value })}
              placeholder="Tell the agent what to do each time this runs…"
              className="min-h-40 rounded-xl border-border bg-card px-3.5 py-3 text-[13px]"
            />
          </Block>
          <Block title="When">
            <Card>
              <WhenEditor value={form.when} onChange={(when) => patch({ when })} />
            </Card>
          </Block>
          <Block title="Session">
            <Card>
              <div className="flex min-h-[52px] items-center gap-4 px-4 py-2.5">
                <span className="w-28 shrink-0 text-[13px]">Project</span>
                <div className="flex min-w-0 flex-1 items-center justify-end">
                  {projectList.length ? (
                    <Picker
                      label="Project"
                      icon={<FolderGit2 />}
                      value={form.projectId}
                      placeholder={existing?.cwd ? folderName(existing.cwd) : 'Project'}
                      options={projectList.map((p) => ({ id: p.id, label: p.name, description: tildify(p.rootPath) }))}
                      onChange={(projectId) => patch({ projectId })}
                    />
                  ) : (
                    <span className="text-[12.5px] text-muted-foreground">Add a project first</span>
                  )}
                </div>
              </div>
              <div className="flex min-h-[52px] items-center gap-4 border-t px-4 py-2.5">
                <span className="w-28 shrink-0 text-[13px]">Agent</span>
                <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-0.5">
                  <DraftPickers value={form.choice} onChange={(choice) => patch({ choice })} />
                </div>
              </div>
              <div className="flex min-h-[52px] items-center gap-4 border-t px-4 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="text-[13px]">Working copy</div>
                  <div className="mt-0.5 text-[12px] text-muted-foreground">The project’s own folder, or a new worktree for each run</div>
                </div>
                <Segmented
                  value={form.worktree && project?.kind === 'git'}
                  onChange={(worktree) => patch({ worktree })}
                  options={[
                    { id: false, label: <><HardDrive />This folder</> },
                    { id: true, label: <><GitBranch />New worktree</>, disabled: project?.kind !== 'git', title: project?.kind === 'git' ? undefined : 'Not a git repository' },
                  ]}
                />
              </div>
              <div className="flex min-h-[52px] items-center gap-4 border-t px-4 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="text-[13px]">Runs a day</div>
                  <div className="mt-0.5 text-[12px] text-muted-foreground">The most it may start in a day. Empty: no limit</div>
                </div>
                <Input className="w-20 text-right tabular-nums" value={form.limit} onChange={(e) => patch({ limit: e.target.value.replace(/\D/g, '') })} placeholder="No limit" />
              </div>
            </Card>
          </Block>
          {problem && !existing && <p className="px-0.5 text-[12px] text-muted-foreground">{problem}</p>}
        </>
      )}
      {existing && (
        <Confirm
          open={deleting}
          onOpenChange={setDeleting}
          title={`Delete ${existing.name}?`}
          about="It stops running and its run history goes with it. The conversations its runs started stay."
          confirm="Delete"
          onConfirm={() => void scheduleOp(existing.id, 'delete')}
        />
      )}
    </div>
  )
}

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mb-6">
      <h2 className="mb-2 px-0.5 text-[13px] font-semibold text-foreground/90">{title}</h2>
      {children}
    </section>
  )
}

/** A time as near as it is: "today 9:00", "tomorrow 9:00", "Mon 9:00", "Dec 3 9:00". */
function nearTime(iso: string): string {
  const at = new Date(iso)
  if (!Number.isFinite(at.getTime())) return ''
  const time = `${at.getHours()}:${String(at.getMinutes()).padStart(2, '0')}`
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const days = Math.round((day(at) - day(new Date())) / 86_400_000)
  if (days === 0) return `today ${time}`
  if (days === 1) return `tomorrow ${time}`
  if (days === -1) return `yesterday ${time}`
  if (Math.abs(days) < 7) return `${at.toLocaleDateString('en-US', { weekday: 'short' })} ${time}`
  return `${at.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} ${time}`
}

function Runs({ runs }: { runs: ScheduleRun[] | 'loading' | undefined }) {
  if (!runs || runs === 'loading') return <Loading rows={3} />
  if (runs.length === 0) return <Empty icon={<ClipboardList />} title="This automation has not run yet" />
  return (
    <Card>
      {runs.map((run) => (
        <RunRow key={run.id} run={run} />
      ))}
    </Card>
  )
}

function RunRow({ run }: { run: ScheduleRun }) {
  const [open, setOpen] = useState(false)
  const [label, tone] =
    run.status === 'succeeded' || run.status === 'completed'
      ? (['Succeeded', 'success'] as const)
      : run.status === 'failed'
        ? (['Failed', 'danger'] as const)
        : run.status === 'canceled'
          ? (['Canceled', 'muted'] as const)
          : (['Running', 'warning'] as const)
  const said = run.error ?? run.output
  const openConversation = async () => {
    if (!run.agentId) return
    try {
      const p = await client.request('fetch_agent_request', { agentId: run.agentId })
      const agent = agentOf(p.agent)
      if (agent) void openFromHistory(agent)
    } catch (error) {
      failed('Could not open the conversation')(error)
    }
  }
  return (
    <div className="px-4 py-3 [&+&]:border-t">
      <div className="flex items-center gap-2.5">
        <Badge tone={tone}>
          {tone === 'warning' && <Spinner className="size-3 text-warning" />}
          {label}
        </Badge>
        <span className="text-[12.5px]">{nearTime(run.started)}</span>
        {took(run) && <span className="text-[12px] text-muted-foreground">· {took(run)}</span>}
        <span className="flex-1" />
        {run.agentId && (
          <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={() => void openConversation()}>
            Open conversation
          </Button>
        )}
      </div>
      {said && (
        <button
          type="button"
          onClick={() => setOpen(!open)}
          className={cn(
            'selectable mt-2 block w-full rounded-md bg-muted/50 px-3 py-2 text-left text-[12.5px] leading-relaxed whitespace-pre-wrap',
            !open && 'line-clamp-3',
            run.error && 'text-destructive',
          )}
        >
          {said}
        </button>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// The page

function ListRow({ s, selected }: { s: Schedule; selected: boolean }) {
  return (
    <button
      type="button"
      onClick={() => set({ pane: { kind: 'edit', id: s.id } })}
      className={cn('flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left outline-none', selected ? 'bg-accent' : 'hover:bg-accent/60')}
    >
      <Dot tone={s.status === 'active' ? 'success' : 'muted'} className="mt-1.5 size-1.5" />
      <span className="min-w-0 flex-1">
        <span className={cn('block truncate text-[13px]', s.status !== 'active' && 'text-foreground/70')}>{s.name}</span>
        <span className="block truncate text-[11.5px] text-muted-foreground">
          {s.status === 'paused' ? 'Paused · ' : ''}
          {s.when} · {folderName(s.cwd)}
        </span>
      </span>
    </button>
  )
}

function SchedulesPage() {
  const { list, error, pane } = useSchedules()
  const [filter, setFilter] = useState('')
  useEffect(() => {
    void loadSchedules()
  }, [])
  const shown = useMemo(() => rank(list ?? [], filter, (s) => [s.name, folderName(s.cwd), s.prompt]), [list, filter])
  const editing = pane.kind === 'edit' ? list?.find((s) => s.id === pane.id) : undefined

  return (
    <div className="flex h-full">
      <div className="flex w-[272px] shrink-0 flex-col border-r">
        <div className="drag h-12 shrink-0" />
        <div className="flex items-center gap-2 px-4 pb-3">
          <h1 className="flex-1 font-serif text-[22px] leading-tight tracking-tight text-foreground/90">Automations</h1>
          <Button variant="ghost" size="icon" title="New automation" className="no-drag text-muted-foreground" onClick={() => set({ pane: { kind: 'gallery' } })}>
            <Plus />
          </Button>
        </div>
        {(list?.length ?? 0) > 4 && (
          <div className="px-3 pb-2">
            <SearchField value={filter} onChange={setFilter} placeholder="Filter automations" />
          </div>
        )}
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-2 pb-3">
          {error && !list && <ErrorLine message={error} onRetry={() => void loadSchedules()} className="mx-1" />}
          {!list && !error && <Loading rows={3} className="px-1" />}
          {list && list.length === 0 && (
            <p className="px-2.5 py-3 text-[12.5px] leading-relaxed text-muted-foreground">
              No automations yet. Pick one on the right to begin.
            </p>
          )}
          {shown.map((s) => (
            <ListRow key={s.id} s={s} selected={pane.kind === 'edit' && pane.id === s.id} />
          ))}
        </div>
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="drag h-12 shrink-0" />
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
          {pane.kind === 'gallery' && <Gallery />}
          {pane.kind === 'new' && <Editor template={pane.template} />}
          {pane.kind === 'edit' && editing && <Editor existing={editing} />}
          {pane.kind === 'edit' && !editing && (
            <div className="flex h-40 items-center justify-center">
              <Spinner />
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

registerPage({ id: 'schedules', label: 'Automations', icon: <Zap />, component: SchedulesPage, sidebarOrder: 30 })
registerCommands([
  {
    id: 'page.schedules',
    label: 'Automations',
    group: 'Go to',
    keywords: ['schedules', 'cron', 'recurring'],
    run: () => showPage('schedules'),
  },
  {
    id: 'schedule.new',
    label: 'New automation',
    group: 'Automations',
    keywords: ['schedule', 'cron'],
    run: () => {
      set({ pane: { kind: 'gallery' } })
      showPage('schedules')
    },
  },
])
