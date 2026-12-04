// Automations: what Aries does on its own.
// Each is what starts it (a time, or something an integration watches
// for) and what it does then (a conversation with its instructions, or a
// command). One made from a plugin keeps the trigger the plugin names, and
// does what the plugin's automation does: how it answers, and the choices
// it offers.
//
// The page is a list beside what is open: an automation to read and
// change, with its runs under it; or, to make one, a few to begin from
// (the ones the installed plugins bring among them) and then the same
// editor, empty or filled in.

import {
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  Cpu,
  Ellipsis,
  Folder,
  GitPullRequest,
  Info,
  Layers,
  LoaderCircle,
  Play,
  Plus,
  SquareTerminal,
  Trash2,
  TriangleAlert,
  Wrench,
  Zap,
} from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { create } from 'zustand'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { isZh, t, tf, useZh } from '@/i18n'
import { agentOf, folderName } from '@aries/core/model'
import { registerCommands, registerPage } from '@/lib/registry'
import { cn } from '@/lib/utils'
import { client, failed, type NewAgentChoice, notify, onConnected, showPage, useApp } from '@/store/app'
import { DraftPickers, initialChoice } from '../agent/pickers'
import { ParamRows } from './AutomationParams'
import {
  cadenceJson,
  daily,
  dayName,
  describe,
  every,
  formatTime,
  localZone,
  parseTime,
  picked,
  weekly,
} from './cadence'
import { openFromHistory } from './History'
import { MarkdownEditor } from './MarkdownEditor'
import { takeHandedAutomation, useHandedAutomation } from './Plugins'
import issuesEn from './prompts/issues.en.md?raw'
import issuesZh from './prompts/issues.zh.md?raw'
import {
  type Plugin,
  type PluginParam,
  paramKey,
  pluginOf,
  runOf,
  type Schedule,
  type ScheduleOrchestrationPolicy,
  type ScheduleRun,
  scheduleOf,
  scheduleOrchestrationOf,
} from './records'
import { Badge, Input, Segmented, Spinner, Switch } from '@/components/blocks'

type Json = Record<string, unknown>

// ---------------------------------------------------------------------------
// State

/** What starts an automation's runs: the time alone, or something an integration watches for. */
type Starts = { kind: 'time' } | { kind: 'event'; integration: string; trigger: string }

const sameStarts = (a: Starts, b: Starts): boolean =>
  a.kind === b.kind &&
  (a.kind === 'time' || (b.kind === 'event' && a.integration === b.integration && a.trigger === b.trigger))

/** An automation to begin from: filled in, and all of it to change. */
interface Template {
  title: string
  about: string
  prompt: string
  starts: Starts
  /** A cron expression or `every:<ms>`; empty leaves the editor's own. */
  cadence: string
  /** What starts it, in words, under its card. */
  when: string
  review: boolean
  /** The plugin's automation it is, for one a plugin brings: the plugin and which of its automations. */
  madeOf?: [string, string]
  /** What it says already for what its trigger and its plugin's automation ask (`trigger/<name>`, `automation/<name>`). */
  said: [string, string][]
  /** How many runs a day it was held to, if it was. */
  limit?: number
  /** A command it runs, for one that came set up so. */
  command?: string
  /** Optional inherited orchestration policy from a plugin automation or shared file. */
  orchestration?: ScheduleOrchestrationPolicy
}

/** Formats persisted run-timeout seconds into an exact minute string without rounding away sub-minute values. */
function formatTimeoutMinutes(secs?: number): string {
  if (!secs || secs <= 0) return ''
  const mins = secs / 60
  return Number.isInteger(mins) ? String(mins) : String(Number(mins.toFixed(4)))
}

const SCRATCH: Template = {
  title: '',
  about: '',
  prompt: '',
  starts: { kind: 'time' },
  cadence: '',
  when: '',
  review: false,
  said: [],
}

/** A command tried from the editor: on its way, or how it went. */
type Trial = null | 'running' | { ok: boolean; output: string; tookMs: number }

type Pane = { kind: 'gallery' } | { kind: 'new'; template: Template; key: number } | { kind: 'edit'; id: string }

interface SchedulesState {
  list: Schedule[] | null
  error?: string
  /** The runs of the automations opened, by id. */
  runs: Record<string, ScheduleRun[] | 'loading'>
  /** The integrations and plugins on the host: they name the triggers and bring automations. */
  plugins: Plugin[]
  pane: Pane
  trial: Trial
}

const useSchedules = create<SchedulesState>(() => ({
  list: null,
  runs: {},
  plugins: [],
  pane: { kind: 'gallery' },
  trial: null,
}))
const set = useSchedules.setState

export async function loadSchedules(): Promise<void> {
  try {
    const payload = await client.request('schedule/list')
    const list = (Array.isArray(payload.schedules) ? payload.schedules : [])
      .map(scheduleOf)
      .filter((s): s is Schedule => !!s)
    set({ list, error: undefined })
  } catch (error) {
    set({ error: (error as Error).message })
  }
}

/** The automations as last loaded (null until then), for the palette to find them by name. */
export const useScheduleList = (): Schedule[] | null => useSchedules((s) => s.list)

/** The Automations page, with automation `id` open in its editor. */
export function openAutomation(id: string): void {
  set({ pane: { kind: 'edit', id } })
  showPage('schedules')
}

async function loadPlugins(): Promise<void> {
  try {
    const payload = await client.request('plugin/list')
    set({
      plugins: (Array.isArray(payload.plugins) ? payload.plugins : []).map(pluginOf).filter((p): p is Plugin => !!p),
    })
  } catch {
    // Without them the triggers are named by their ids.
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
    failed(t('Could not load the runs'))(error)
  }
}

async function scheduleOp(id: string, op: 'pause' | 'resume' | 'run-once' | 'delete'): Promise<void> {
  // Shown at once; the list says again what it is.
  if (op === 'pause' || op === 'resume')
    set((s) => ({
      list: s.list?.map((x) => (x.id === id ? { ...x, status: op === 'pause' ? 'paused' : 'active' } : x)) ?? null,
    }))
  try {
    await client.request(`schedule/${op}`, { scheduleId: id }, op === 'run-once' ? 60_000 : 30_000)
    if (op === 'run-once') setTimeout(() => void loadRuns(id), 800)
  } catch (error) {
    failed(t('Could not change the automation'))(error)
  }
  void loadSchedules()
}

/** Runs `command` once on the host, in `cwd`, as an automation would; nothing is kept of it. */
async function tryCommand(command: string, cwd: string): Promise<void> {
  if (!command.trim() || useSchedules.getState().trial === 'running') return
  set({ trial: 'running' })
  try {
    const p = await client.request('automation/try', { command: command.trim(), cwd }, 11 * 60_000)
    set({
      trial: {
        ok: p.ok === true,
        output: typeof p.output === 'string' ? p.output : '',
        tookMs: typeof p.tookMs === 'number' ? p.tookMs : 0,
      },
    })
  } catch (error) {
    set({ trial: { ok: false, output: (error as Error).message, tookMs: 0 } })
  }
}

onConnected(() => {
  if (useSchedules.getState().list) {
    void loadSchedules()
    void loadPlugins()
  }
})

/** Opens the automations page on a new automation, filled in as it came with a file someone handed on (`plugin/install`'s `automation`). */
export function openHandedAutomation(v: unknown): void {
  const o = (x: unknown): Json => (x && typeof x === 'object' ? (x as Json) : {})
  const s = (k: string): string => (typeof o(v)[k] === 'string' ? (o(v)[k] as string) : '')
  const said = (k: string, under: string): [string, string][] =>
    Object.entries(o(o(v)[k]))
      .filter((e): e is [string, string] => typeof e[1] === 'string')
      .map(([name, value]) => [`${under}/${name}`, value])
  const cadence = o(o(v).cadence)
  const limit =
    typeof o(v).dailyLimit === 'number' && (o(v).dailyLimit as number) > 0 ? (o(v).dailyLimit as number) : undefined
  set({
    pane: {
      kind: 'new',
      key: Date.now(),
      template: {
        title: s('name'),
        about: '',
        prompt: s('prompt'),
        command: s('command') || undefined,
        starts: s('integration')
          ? { kind: 'event', integration: s('integration'), trigger: s('trigger') }
          : { kind: 'time' },
        cadence:
          cadence.type === 'every'
            ? `every:${cadence.everyMs ?? 0}`
            : typeof cadence.expression === 'string'
              ? cadence.expression
              : '',
        when: '',
        review: false,
        madeOf: s('plugin') ? [s('plugin'), s('template')] : undefined,
        said: [...said('triggerOptions', 'trigger'), ...said('options', 'automation')],
        limit,
        orchestration: scheduleOrchestrationOf(o(v).orchestration),
      },
    },
  })
  showPage('schedules')
}

// ---------------------------------------------------------------------------
// The ones to begin from

/** The ones that come with Aries, and each automation an installed plugin brings. */
function templates(plugins: Plugin[]): Template[] {
  const zh = isZh()
  const pick = (words: [string, string]) => (zh ? words[1] : words[0])
  const timed = (
    title: [string, string],
    about: [string, string],
    prompt: [string, string],
    cron: string,
    review: boolean,
  ): Template => ({
    title: pick(title),
    about: pick(about),
    prompt: pick(prompt),
    starts: { kind: 'time' },
    cadence: cron,
    when: describe(cron),
    review,
    said: [],
  })
  const list: Template[] = []
  for (const plugin of plugins.filter((p) => p.kind === 'plugin' && !p.error && p.enabled)) {
    // What it counts on, said under each of its cards.
    const needs = plugin.requires.map((need) => need.name)
    for (const automation of plugin.automations) {
      // The trigger that starts it is an integration's: its name and how often it looks are read from there.
      const trigger = plugins
        .find((p) => p.kind === 'integration' && p.id === automation.integration)
        ?.triggers.find((x) => x.id === automation.trigger)
      const startsOn = trigger ? trigger.label : automation.integration ? automation.integration : t('On time')
      list.push({
        title: automation.name,
        about: automation.description,
        prompt: automation.prompt,
        starts: automation.integration
          ? { kind: 'event', integration: automation.integration, trigger: automation.trigger }
          : { kind: 'time' },
        cadence: trigger && trigger.everyMs >= 60_000 ? `every:${trigger.everyMs}` : '',
        when: needs.length ? `${startsOn} · ${tf('Needs {}', needs.join(zh ? '、' : ', '))}` : startsOn,
        review: automation.category === 'review',
        madeOf: [plugin.id, automation.id],
        said: [],
        orchestration: automation.orchestration,
      })
    }
  }
  // New issues answered and fixed, on the GitHub integration's trigger while it is there and on.
  // Not a plugin: it needs nothing beyond the integration (this computer's `gh`). Without one, a
  // later comment on an issue is told the same prompt, so the prompt covers both (`{{kind}}`).
  const issues = plugins
    .find((p) => p.kind === 'integration' && p.id === 'github' && !p.error && p.enabled)
    ?.triggers.find((x) => x.id === 'issue-opened')
  if (issues)
    list.push({
      title: pick(['Answer and fix new issues', '处理新 issue']),
      about: pick([
        'Decides whether a new issue needs fixing and answers it there; a bug it can fix becomes a pull request',
        '有新 issue 时判断要不要修，在 issue 里回复；能修的缺陷修好并开 PR',
      ]),
      prompt: (zh ? issuesZh : issuesEn).trim(),
      starts: { kind: 'event', integration: 'github', trigger: issues.id },
      cadence: issues.everyMs >= 60_000 ? `every:${issues.everyMs}` : '',
      when: pick(['When a new issue is opened', '仓库里有新 issue 时']),
      review: false,
      said: [],
      // Anyone may file an issue: a day's runs are held to a few, unless changed here.
      limit: 20,
    })
  list.push(
    timed(
      ['Find bugs in recent commits', '找出最近提交里的 bug'],
      [
        'Reads what was committed since the last working day and reports what would break',
        '读上一个工作日以来的提交，报告会出问题的地方',
      ],
      [
        'Read the commits on the default branch since the last working day (`git log --since`), and look for bugs that would break things: wrong logic, data loss, security holes, missed edge cases. For each, say the file and line, why it is wrong, and how to fix it. Do not change any files. If nothing is wrong, say so in one line.',
        '读默认分支上自上一个工作日以来的提交（`git log --since`），找会出问题的 bug：逻辑错误、数据丢失、安全漏洞、漏掉的边界情况。每个问题写清文件和行号、为什么错、怎么改。不要修改任何文件。没有问题就用一句话说明。',
      ],
      '0 9 * * 1-5',
      true,
    ),
    timed(
      ['Add tests for risky changes', '给有风险的改动补测试'],
      [
        'Finds recent logic without tests and writes them on a branch of its own',
        '找出最近没有测试覆盖的逻辑，在单独的分支上补上',
      ],
      [
        'Look at the changes of the last few days and find logic that matters and has no test. Write focused tests for the riskiest of it, run them, and leave them on a new branch with a summary of what each covers. Do not change the code under test.',
        '看最近几天的改动，找出重要但没有测试的逻辑。给风险最高的部分写针对性的测试并运行，放在一个新分支上，附上每个测试覆盖了什么。不要改被测试的代码。',
      ],
      '0 11 * * 1-5',
      true,
    ),
    timed(
      ['Audit dependencies', '依赖审计'],
      ['Checks for known vulnerabilities and long-outdated packages once a week', '每周检查已知漏洞和严重过期的依赖'],
      [
        "Audit this project's dependencies with the package manager's own audit command. List the known vulnerabilities by severity with the version that fixes each, and the packages more than a major version behind. Do not upgrade anything: only report.",
        '用包管理器自带的审计命令检查这个项目的依赖。按严重程度列出已知漏洞和修复它的版本，以及落后超过一个大版本的包。不要升级任何东西，只报告。',
      ],
      '30 9 * * 1',
      false,
    ),
    timed(
      ['Weekly changelog', '每周更新日志'],
      ['Writes up what changed this week, in words a user would read', '把这一周的改动写成用户看得懂的更新说明'],
      [
        "Read this week's merged changes (`git log --since='7 days ago'`) and write a changelog a user would read: what is new, what was fixed, what changed in behavior. Leave out refactors and chores. Do not change any files: answer with the text.",
        "读这一周合并的改动（`git log --since='7 days ago'`），写一份用户看得懂的更新说明：新增了什么、修了什么、行为有什么变化。重构和杂项不写。不要修改任何文件，直接回复文字。",
      ],
      '0 16 * * 5',
      false,
    ),
    timed(
      ['Repository health check', '仓库体检'],
      ['Stale branches, failing checks and what has sat unreviewed', '过期分支、失败的检查、长期没人看的 PR'],
      [
        "Check this repository's health: branches merged or untouched for a month, open pull requests waiting more than a week, and whether the default branch's latest checks pass (`gh`). Report each as a short list. Do not delete or change anything.",
        '检查这个仓库的状况：已合并或一个月没动的分支、等了超过一周的 PR、默认分支最近的检查是否通过（用 `gh`）。每项列一个简短清单。不要删除或修改任何东西。',
      ],
      '0 9 * * 1',
      false,
    ),
  )
  return list
}

/** The mark of a trigger or a template: its glyph on a soft square. */
function GlyphTile({ children }: { children: ReactNode }) {
  return (
    <span className="flex size-[34px] shrink-0 items-center justify-center rounded-lg bg-foreground/6 text-muted-foreground [&_svg]:size-4">
      {children}
    </span>
  )
}

/** The segmented control on this page: a little larger than the settings' own. */
function Seg<T extends string | number | boolean | null>(props: Parameters<typeof Segmented<T>>[0]) {
  return (
    <Segmented<T>
      {...props}
      className={cn(
        'h-[34px] w-fit rounded-lg p-[3px] *:data-[slot=toggle-group-item]:h-7 [&_[data-slot=toggle-group-item]]:px-3 [&_[data-slot=toggle-group-item]]:text-[13.5px]',
        props.className,
      )}
    />
  )
}

type Kind = 'all' | 'review' | 'upkeep' | 'plugins'

function Gallery() {
  useZh()
  const [kind, setKind] = useState<Kind>('all')
  const plugins = useSchedules((s) => s.plugins)
  // What the installed plugins bring, as they are now.
  useEffect(() => {
    void loadPlugins()
  }, [])
  const start = (template: Template) => set({ pane: { kind: 'new', template, key: Date.now() } })
  const fitting = templates(plugins).filter((tp) =>
    kind === 'all' ? true : kind === 'review' ? tp.review : kind === 'upkeep' ? !tp.review : !!tp.madeOf,
  )
  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-[820px] flex-col gap-4 px-6 pt-6 pb-16">
        <h1 className="text-[24px] leading-tight font-semibold tracking-tight">{t('New automation')}</h1>
        <p className="text-[14px] text-muted-foreground">
          {t('Begin from one of these, or from nothing. All of it can be changed')}
        </p>
        <Seg<Kind>
          value={kind}
          onChange={setKind}
          options={[
            { id: 'all', label: t('All') },
            { id: 'review', label: t('Code review') },
            { id: 'upkeep', label: t('Upkeep') },
            { id: 'plugins', label: t('From plugins') },
          ]}
        />
        {kind === 'plugins' && fitting.length === 0 ? (
          <div className="flex flex-col items-start gap-3 py-6">
            <p className="text-[14px] text-muted-foreground">{t('No plugin brings one yet')}</p>
            <Button variant="outline" size="sm" onClick={() => showPage('plugins')}>
              <Layers />
              {t('Open Plugins')}
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap gap-4">
              {kind === 'all' && (
                <TemplateCard
                  icon={<Plus />}
                  title={t('Start from scratch')}
                  about={t('Write your own instructions and pick what starts it')}
                  onClick={() => start(SCRATCH)}
                />
              )}
              {fitting.map((tp) => {
                // Started by what an integration watches for, not at a time.
                const event = !!tp.madeOf || tp.starts.kind === 'event'
                return (
                  <TemplateCard
                    key={`${tp.madeOf?.join('/') ?? ''}${tp.title}`}
                    icon={event ? <Zap /> : tp.review ? <GitPullRequest /> : <Wrench />}
                    event={event}
                    title={tp.title}
                    about={tp.about}
                    when={tp.when}
                    onClick={() => start(tp)}
                  />
                )
              })}
            </div>
            {kind === 'plugins' && (
              <div>
                <Button variant="ghost" size="sm" onClick={() => showPage('plugins')}>
                  <Layers />
                  {t('Open Plugins')}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

function TemplateCard({
  icon,
  title,
  about,
  when,
  event,
  onClick,
}: {
  icon: ReactNode
  title: string
  about: string
  when?: string
  event?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={title}
      className="flex min-h-[116px] max-w-[420px] min-w-[280px] flex-1 basis-[280px] flex-col gap-3 rounded-xl border bg-card p-4 text-left outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      <span className="flex gap-3">
        <GlyphTile>{icon}</GlyphTile>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="text-[14px] font-medium">{title}</span>
          <span className="line-clamp-3 text-[13px] leading-snug text-muted-foreground">{about}</span>
        </span>
      </span>
      <span className="flex-1" />
      {when && (
        <span className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
          {event ? (
            <Zap className="size-3 text-muted-foreground/70" />
          ) : (
            <CalendarClock className="size-3 text-muted-foreground/70" />
          )}
          <span className="truncate">{when}</span>
        </span>
      )}
    </button>
  )
}

// ---------------------------------------------------------------------------
// Words

/** What starts `s`, in a few words. */
function startsWords(s: Schedule, plugins: Plugin[]): string {
  if (s.integration) {
    const label = plugins
      .find((p) => p.id === s.integration)
      ?.triggers.find((x) => !s.trigger || x.id === s.trigger)?.label
    return label ?? s.integration
  }
  if (s.probe) return t('When a script finds something')
  if (s.timed) return describe(s.expression)
  return t('When told')
}

/** The project a folder is, by its name; else the folder's own. */
function projectName(path: string): string {
  return Object.values(useApp.getState().projects).find((p) => p.rootPath === path)?.name ?? folderName(path)
}

/** What a conversation of `s` runs on: its model, else its provider by name; in full, the provider, the model and the access mode. */
function runsOnWords(s: Schedule, full: boolean): string {
  const provider = s.provider ? s.provider.charAt(0).toUpperCase() + s.provider.slice(1) : ''
  const model = s.model
    ? (useApp
        .getState()
        .providers.find((p) => p.id === s.provider)
        ?.models.find((m) => m.id === s.model)?.label ?? s.model)
    : ''
  if (!full) return model || provider
  return [provider, model, s.mode].filter(Boolean).join(' · ')
}

const pad = (n: number) => String(n).padStart(2, '0')

/** A time the service gave on this computer's clock: `11-11 09:00`, with the seconds for a run. */
function localTime(at: string, seconds: boolean): string {
  const d = new Date(at)
  if (!Number.isFinite(d.getTime())) return at.slice(0, 16).replace('T', ' ')
  const day = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  return seconds ? `${day}:${pad(d.getSeconds())}` : day
}

const whenLabel = (at?: string): string => (at ? localTime(at, false) : '—')

/** How long a run took: `42s`, `3m 05s`. */
function took(run: ScheduleRun): string | undefined {
  if (!run.ended) return undefined
  const secs = Math.max(0, Math.round((Date.parse(run.ended) - Date.parse(run.started)) / 1000))
  if (!Number.isFinite(secs)) return undefined
  return secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${pad(secs % 60)}s`
}

// ---------------------------------------------------------------------------
// The editor

type Repeat = 'every' | 'daily' | 'weekly' | 'custom'

/** An automation to read and change, or a new one to fill in: what starts it, what it does, where, and (of one there is) its runs. */
function Editor({ existing, template }: { existing?: Schedule; template: Template }) {
  useZh()
  const projects = useApp((s) => s.projects)
  const providers = useApp((s) => s.providers)
  const lastChoice = useApp((s) => s.lastChoice)
  const plugins = useSchedules((s) => s.plugins)
  const trial = useSchedules((s) => s.trial)
  const live = useSchedules((s) => (existing ? s.list?.find((x) => x.id === existing.id) : undefined)) ?? existing
  const projectList = useMemo(
    () =>
      Object.values(projects)
        .filter((p) => p.rootPath)
        .sort((a, b) => a.name.localeCompare(b.name)),
    [projects],
  )

  const isEdit = !!existing
  // The plugin's automation it was made from: that stays what it is for as long as the automation is.
  const madeOf: [string, string] | undefined = existing
    ? existing.plugin
      ? [existing.plugin, existing.template]
      : undefined
    : template.madeOf
  // One that messages an agent it already has: no folder to pick.
  const noFolder = !!existing && !existing.cwd
  const expressionWas = existing
    ? existing.timed && existing.expression
      ? existing.expression
      : template.cadence || undefined
    : template.cadence || undefined
  const was = expressionWas ? picked(expressionWas) : undefined

  const [name, setName] = useState(existing ? existing.givenName : template.title)
  const [prompt, setPrompt] = useState(existing ? existing.prompt : template.prompt)
  const [path, setPath] = useState(existing?.cwd || projectList[0]?.rootPath || '')
  const [worktree, setWorktree] = useState(existing?.worktree ?? false)
  const [starts, setStarts] = useState<Starts>(
    existing
      ? existing.integration
        ? { kind: 'event', integration: existing.integration, trigger: existing.trigger }
        : { kind: 'time' }
      : template.starts,
  )
  // Scripts of its own are not the editor's to write; one made elsewhere keeps what it has through an edit here.
  const probe = existing?.probe ?? ''
  const reply = existing?.reply ?? ''
  const probing = starts.kind !== 'time' || !!probe
  const [commanding, setCommanding] = useState(existing ? !!existing.command : !!template.command)
  const [command, setCommand] = useState(existing?.command ?? template.command ?? '')
  // What one there is runs on, picked again: until then it stays as it was made.
  const [repicking, setRepicking] = useState(false)
  const [choice, setChoice] = useState<NewAgentChoice>(() => initialChoice(providers, lastChoice))
  const baseOrch = existing?.orchestration ?? template.orchestration
  const initialRunTimeoutText = formatTimeoutMinutes(baseOrch?.runTimeoutSecs)
  const [limit, setLimit] = useState(String(existing?.dailyLimit ?? template.limit ?? ''))
  const [allowOrch, setAllowOrch] = useState<boolean>(baseOrch?.allowOrchestration ?? true)
  const [orchMaxWorkers, setOrchMaxWorkers] = useState(
    baseOrch?.maxWorkers !== undefined ? String(baseOrch.maxWorkers) : '',
  )
  const [orchRunTimeoutMin, setOrchRunTimeoutMin] = useState(initialRunTimeoutText)
  const [repeat, setRepeat] = useState<Repeat>(
    was?.kind === 'every' ? 'every' : was?.kind === 'weekly' ? 'weekly' : was?.kind === 'custom' ? 'custom' : 'daily',
  )
  // Every `count` of a unit: 1 a minute, 60 an hour, 1440 a day.
  const [count, setCount] = useState(was?.kind === 'every' ? String(was.count) : '1')
  const [unit, setUnit] = useState<1 | 60 | 1440>(was?.kind === 'every' ? was.unit : 60)
  const [time, setTime] = useState(was?.kind === 'daily' || was?.kind === 'weekly' ? formatTime(was.time) : '9:00')
  // Monday to Friday; 0 is Sunday.
  const [days, setDays] = useState<number[]>(was?.kind === 'weekly' ? was.days : [1, 2, 3, 4, 5])
  const [custom, setCustom] = useState(was?.kind === 'custom' ? was.expression : '0 9 * * 1-5')
  // What this one says for what its trigger and its plugin's automation ask.
  const [drafts, setDrafts] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      existing
        ? [
            ...existing.triggerOptions.map(([n, v]) => [`trigger/${n}`, v]),
            ...existing.options.map(([n, v]) => [`automation/${n}`, v]),
          ]
        : template.said,
    ),
  )
  const [choosing, setChoosing] = useState(!isEdit && !template.title)
  const [pacing, setPacing] = useState(false)
  const [history, setHistory] = useState(false)

  // The editor opened on another automation: what the last try said is not about this one. The triggers, as they are now.
  useEffect(() => {
    if (useSchedules.getState().trial !== 'running') set({ trial: null })
    void loadPlugins()
  }, [])
  useEffect(() => {
    if (!path && projectList[0]) setPath(projectList[0].rootPath)
  }, [projectList, path])
  useEffect(() => {
    if (!choice.provider && providers.length) setChoice(initialChoice(providers, lastChoice))
  }, [providers, lastChoice, choice.provider])
  const existingId = existing?.id
  useEffect(() => {
    if (existingId) void loadRuns(existingId)
  }, [existingId])

  const minutes = (() => {
    const n = Number(count.trim())
    return Number.isInteger(n) && n >= 1 && n <= 999 ? n * unit : null
  })()
  // The cron expression of what is picked, when it is whole.
  const expression: string | null = (() => {
    if (repeat === 'every') return minutes ? every(minutes) : null
    const at = parseTime(time)
    if (repeat === 'daily') return at ? daily(at) : null
    if (repeat === 'weekly') return at ? weekly(days, at) : null
    return custom.trim().split(/\s+/).length === 5 ? custom.trim() : null
  })()
  // Whether there is enough to keep.
  const does = commanding ? !!command.trim() : !!prompt.trim()
  const whole = does && (noFolder || !!path) && !!expression

  const save = async () => {
    if (!whole || !expression) return
    // The one or the other: a command leaves no instructions behind it.
    const integration = starts.kind === 'event' ? starts.integration : ''
    const trigger = starts.kind === 'event' ? starts.trigger : ''
    const [plugin, tpl] = madeOf ?? ['', '']
    // What it says for what each asks: as it stands in the editor, said or left as the manifest gives it.
    const stands = (params: PluginParam[]) =>
      Object.fromEntries(params.map((p) => [p.name, drafts[paramKey(p)] ?? p.value]))
    const triggerParams =
      plugins
        .find((p) => p.kind === 'integration' && p.id === integration)
        ?.triggers.find((x) => !trigger || x.id === trigger)?.params ?? []
    const automationParams =
      plugins.find((p) => p.kind === 'plugin' && p.id === plugin)?.automations.find((x) => !tpl || x.id === tpl)
        ?.params ?? []
    const scripted = !integration && !plugin
    const cmd = commanding ? command.trim() : ''
    const dailyLimit = Number(limit.trim()) > 0 && Number.isInteger(Number(limit.trim())) ? Number(limit.trim()) : null
    const parsedMaxWorkers =
      orchMaxWorkers.trim() !== '' &&
      Number.isInteger(Number(orchMaxWorkers.trim())) &&
      Number(orchMaxWorkers.trim()) >= 0 &&
      Number(orchMaxWorkers.trim()) <= 64
        ? Number(orchMaxWorkers.trim())
        : undefined
    const runTimeoutEdited = orchRunTimeoutMin.trim() !== initialRunTimeoutText.trim()
    const parsedRunTimeoutSecs = !runTimeoutEdited
      ? baseOrch?.runTimeoutSecs
      : orchRunTimeoutMin.trim() === ''
        ? undefined
        : Number.isFinite(Number(orchRunTimeoutMin.trim())) && Number(orchRunTimeoutMin.trim()) >= 0
          ? Number(orchRunTimeoutMin.trim()) === 0
            ? 0
            : Math.max(1, Math.round(Number(orchRunTimeoutMin.trim()) * 60))
          : baseOrch?.runTimeoutSecs
    const orchDirty =
      allowOrch !== (baseOrch?.allowOrchestration ?? true) ||
      parsedMaxWorkers !== baseOrch?.maxWorkers ||
      parsedRunTimeoutSecs !== baseOrch?.runTimeoutSecs
    const shouldSendOrch =
      !commanding && (orchDirty || !!existing?.orchestration || (!!template.orchestration && !madeOf))
    const orchestrationPayload: Json | undefined = shouldSendOrch
      ? {
          allowOrchestration: allowOrch,
          ...(baseOrch?.maxDepth !== undefined ? { maxDepth: baseOrch.maxDepth } : {}),
          ...(baseOrch?.workerTimeoutSecs !== undefined ? { workerTimeoutSecs: baseOrch.workerTimeoutSecs } : {}),
          ...(parsedMaxWorkers !== undefined ? { maxWorkers: parsedMaxWorkers } : {}),
          ...(parsedRunTimeoutSecs !== undefined ? { runTimeoutSecs: parsedRunTimeoutSecs } : {}),
        }
      : undefined
    const provider = choice.provider || 'claude'
    // The mode the editor shows: auto where none was chosen, since nobody is there to answer a run. Left to a plugin to say, for one made from it.
    const mode = choice.modeId ?? (plugin ? undefined : 'auto')
    const cadence = cadenceJson(expression, localZone())
    try {
      if (existing) {
        const msg: Json = {
          scheduleId: existing.id,
          name: name.trim() || null,
          prompt: commanding ? '' : prompt,
          cadence,
          probe: scripted ? probe.trim() : '',
          reply: scripted ? reply.trim() : '',
          integration,
          trigger,
          triggerOptions: stands(triggerParams),
          plugin,
          template: tpl,
          options: stands(automationParams),
          command: cmd,
          dailyLimit,
          ...(orchestrationPayload ? { orchestration: orchestrationPayload } : {}),
        }
        // Only a schedule that starts an agent has a folder to change.
        if (!noFolder && path)
          msg.newAgentConfig = { cwd: path, isolation: !commanding && worktree ? 'worktree' : 'local' }
        // What it runs on, when that was picked again: the rest of how it was made stays.
        if (repicking)
          msg.newAgentConfig = {
            ...(msg.newAgentConfig as Json | undefined),
            provider,
            model: choice.model ?? null,
            modeId: mode ?? null,
          }
        await client.request('schedule/update', msg)
        notify(t('Saved'))
      } else {
        const config: Json = {
          provider,
          cwd: noFolder ? '' : path,
          isolation: !commanding && worktree ? 'worktree' : 'local',
        }
        if (choice.model) config.model = choice.model
        if (mode) config.modeId = mode
        if (choice.thinkingId) config.thinkingOptionId = choice.thinkingId
        const msg: Json = { prompt: commanding ? '' : prompt, cadence, target: { type: 'new-agent', config } }
        if (name.trim()) msg.name = name.trim()
        if (dailyLimit) msg.dailyLimit = dailyLimit
        if (orchestrationPayload) msg.orchestration = orchestrationPayload
        const triggerOptions = stands(triggerParams)
        const options = stands(automationParams)
        if (Object.keys(options).length) msg.options = options
        if (Object.keys(triggerOptions).length) msg.triggerOptions = triggerOptions
        for (const [key, value] of Object.entries({
          probe: scripted ? probe : '',
          reply: scripted ? reply : '',
          integration,
          trigger,
          plugin,
          template: tpl,
          command: cmd,
        }))
          if (value.trim()) msg[key] = value.trim()
        const payload = await client.request('schedule/create', msg)
        const made = scheduleOf(payload.schedule)
        if (made)
          set((s) => ({
            list: [...(s.list ?? []).filter((x) => x.id !== made.id), made],
            pane: { kind: 'edit', id: made.id },
          }))
      }
      void loadSchedules()
    } catch (error) {
      failed(existing ? t('Could not save the automation') : t('Could not create the automation'))(error)
    }
  }

  // ------------------------------------------------------------------ the head
  const active = live?.status === 'active'
  const rule = <span className="h-4 w-px bg-border" />
  const head = (
    <div className={cn('scroll-thin overflow-y-hidden [scrollbar-gutter:stable]', isEdit && 'border-b')}>
      <div className="mx-auto flex w-full max-w-[820px] flex-col gap-3 px-6 pt-6">
        <div className="flex items-center gap-2">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('Untitled automation')}
            aria-label={t('Name')}
            spellCheck={false}
            className="h-11 min-w-0 flex-1 bg-transparent text-[24px] font-semibold tracking-tight outline-none placeholder:text-muted-foreground/70"
          />
          {existing ? (
            <>
              <Button variant="outline" onClick={() => void scheduleOp(existing.id, 'run-once')}>
                <Play />
                {t('Run now')}
              </Button>
              <Button disabled={!whole} onClick={() => void save()}>
                {t('Save')}
              </Button>
            </>
          ) : (
            <>
              <Button variant="secondary" onClick={() => set({ pane: { kind: 'gallery' } })}>
                {t('Cancel')}
              </Button>
              <Button disabled={!whole} onClick={() => void save()}>
                {t('Create')}
              </Button>
            </>
          )}
        </div>
        {/* Under the name, on one line: whether it is on, where it works, and the rest of what is done with it. */}
        <div className="flex min-h-7 items-center gap-3">
          {existing && (
            <>
              <label className="flex items-center gap-2">
                <Switch
                  checked={active}
                  onCheckedChange={(on) => void scheduleOp(existing.id, on ? 'resume' : 'pause')}
                  aria-label={t('Active')}
                />
                <span className="text-[13px] text-muted-foreground">{active ? t('Active') : t('Paused')}</span>
              </label>
              {rule}
            </>
          )}
          {!noFolder && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="-ml-2 flex h-7 items-center gap-1.5 rounded-md px-2 text-[13px] text-muted-foreground outline-none hover:bg-accent hover:text-foreground data-[state=open]:bg-accent [&_svg]:size-3.5"
                >
                  <Folder />
                  <span className="max-w-60 truncate">{path ? projectName(path) : t('Project')}</span>
                  <ChevronDown className="opacity-70" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-h-80 min-w-52">
                <DropdownMenuLabel className="text-[12px] text-muted-foreground">{t('Project')}</DropdownMenuLabel>
                {projectList.map((p) => (
                  <DropdownMenuItem key={p.id} onSelect={() => setPath(p.rootPath)}>
                    <Folder />
                    <span className="flex-1 truncate">{p.name}</span>
                    {p.rootPath === path && <Check />}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {existing && (
            <>
              {rule}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label={t('More')}
                    className="flex size-7 items-center justify-center rounded-full text-muted-foreground outline-none hover:bg-accent data-[state=open]:bg-accent"
                  >
                    <Ellipsis className="size-4" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  <DropdownMenuItem
                    variant="destructive"
                    onSelect={() => {
                      void scheduleOp(existing.id, 'delete')
                      set({ pane: { kind: 'gallery' } })
                    }}
                  >
                    <Trash2 />
                    {t('Delete automation')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <span className="flex-1" />
              {/* When it runs next and ran last: read as the list is, so a pause shows without opening it again. */}
              <span className="truncate text-[13px] text-muted-foreground/70">
                {active
                  ? `${t('next')} ${whenLabel(live?.nextRun)} · ${t('last')} ${whenLabel(live?.lastRun)}`
                  : `${t('last')} ${whenLabel(live?.lastRun)}`}
              </span>
            </>
          )}
        </div>
        {live?.probeError && (
          <p className="text-[13px] text-destructive">{`${t('Probe failed: ')}${live.probeError}`}</p>
        )}
        {isEdit && (
          <div className="flex gap-5 pt-2" role="tablist">
            {[
              [false, t('Settings')],
              [true, t('Run history')],
            ].map(([on, label]) => (
              <button
                key={String(on)}
                type="button"
                role="tab"
                aria-selected={history === on}
                onClick={() => setHistory(on as boolean)}
                className={cn(
                  'flex h-9 flex-col justify-end gap-2 rounded-md text-[14px] font-medium outline-none',
                  history === on ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {label}
                <span className={cn('h-0.5 rounded-full', history === on ? 'bg-foreground' : 'bg-transparent')} />
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )

  // ------------------------------------------------------------ what starts it
  type Option = { starts: Starts; glyph: ReactNode; title: string; about: string; picked: () => void }
  const options: Option[] = [
    {
      starts: { kind: 'time' },
      glyph: <CalendarClock />,
      title: t('On time'),
      about: t('At the times you set below'),
      picked: () => {},
    },
  ]
  // Of those turned on: one turned off starts nothing.
  for (const plugin of plugins.filter((p) => p.kind === 'integration' && !p.error && p.enabled)) {
    for (const trigger of plugin.triggers) {
      options.push({
        starts: { kind: 'event', integration: plugin.id, trigger: trigger.id },
        glyph: <Zap />,
        // Named by its plugin when its own words do not say whose it is.
        title: trigger.label === plugin.name ? trigger.label : `${plugin.name} · ${trigger.label}`,
        about: trigger.description || plugin.description,
        picked: () => {
          // How often it suggests looking.
          if (trigger.everyMs >= 60_000) {
            setRepeat('every')
            setUnit(1)
            setCount(String(Math.min(999, Math.floor(trigger.everyMs / 60_000))))
          }
        },
      })
    }
  }
  const optionWords = (title: string, about: string) => (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-left">
      <span className="text-[14px] font-medium">{title}</span>
      {about && <span className="line-clamp-2 text-[13px] text-muted-foreground">{about}</span>}
    </span>
  )
  const current = options.find((o) => sameStarts(o.starts, starts))
  const triggers = choosing ? (
    <div className="flex flex-col gap-0.5 p-2">
      {options.map((o) => (
        <button
          key={o.starts.kind === 'event' ? `${o.starts.integration}/${o.starts.trigger}` : 'time'}
          type="button"
          aria-label={o.title}
          onClick={() => {
            setStarts(o.starts)
            o.picked()
            setChoosing(false)
          }}
          className="flex items-center gap-3 rounded-sm p-2 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <GlyphTile>{o.glyph}</GlyphTile>
          {optionWords(o.title, o.about)}
          <span className="w-5">{sameStarts(o.starts, starts) && <Check className="size-4 text-primary" />}</span>
        </button>
      ))}
    </div>
  ) : (
    <div className="flex items-center gap-3 p-4">
      {current ? (
        <>
          <GlyphTile>{current.glyph}</GlyphTile>
          {optionWords(current.title, current.about)}
        </>
      ) : starts.kind === 'event' ? (
        // One on an integration no longer installed still says so.
        <>
          <GlyphTile>
            <TriangleAlert />
          </GlyphTile>
          {optionWords(starts.integration, t('This integration is not installed'))}
        </>
      ) : null}
      {!madeOf && (
        <Button variant="outline" size="sm" onClick={() => setChoosing(true)}>
          {t('Change')}
        </Button>
      )}
    </div>
  )
  // What it counts on, when that is not ready yet: the integration behind the trigger picked, then those its plugin names.
  const unready = (() => {
    const behindTrigger =
      starts.kind === 'event' ? plugins.find((p) => p.kind === 'integration' && p.id === starts.integration) : undefined
    if (behindTrigger) {
      const ready =
        behindTrigger.params.every((p) => p.filled || p.optional) && (!behindTrigger.setup || !!behindTrigger.account)
      if (!behindTrigger.enabled)
        return tf('“{}” is turned off under Integrations: this starts nothing until it is on again', behindTrigger.name)
      if (!ready) return tf('Set “{}” up under Integrations first, or this never starts', behindTrigger.name)
    }
    const plugin = madeOf ? plugins.find((p) => p.kind === 'plugin' && p.id === madeOf[0]) : undefined
    if (plugin) {
      if (!plugin.enabled)
        return tf('“{}” is turned off under Plugins: this does nothing until it is on again', plugin.name)
      const need = plugin.requires.find((n) => !n.ready)
      if (need) return tf('“{}” needs {}: set that up under Integrations first', plugin.name, need.name)
    }
    return null
  })()
  // What each automation says for itself: what its trigger asks, then what the plugin's automation it was made from asks.
  const paramBlocks: { plugin: string; params: PluginParam[] }[] = []
  if (starts.kind === 'event') {
    const behind = plugins.find((p) => p.kind === 'integration' && p.id === starts.integration)
    const found = behind?.triggers.find((x) => !starts.trigger || x.id === starts.trigger)
    if (behind && found?.params.length) paramBlocks.push({ plugin: behind.id, params: found.params })
  }
  if (madeOf) {
    const behind = plugins.find((p) => p.kind === 'plugin' && p.id === madeOf[0])
    const found = behind?.automations.find((x) => !madeOf[1] || x.id === madeOf[1])
    if (behind && found?.params.length) paramBlocks.push({ plugin: behind.id, params: found.params })
  }
  // What was picked, said back: the check that it was understood.
  const summary = expression
    ? repeat === 'custom' && describe(expression).startsWith('cron ')
      ? t('Runs on this cron expression')
      : probing
        ? describe(expression)
        : `${t('Runs: ')}${describe(expression)}`
    : repeat === 'custom'
      ? t('Five fields: minute, hour, day, month, weekday')
      : repeat === 'every'
        ? t('Type a number, like 45')
        : repeat === 'weekly' && days.length === 0
          ? t('Pick at least one day')
          : t('Type a time, like 9:30 or 18:00')
  const short = 'h-[34px] rounded-full text-center text-[13px]'
  const lead = (label: string) => <span className="text-[13px] font-medium text-muted-foreground">{label}</span>
  const timeRow = (
    <div className="flex items-center gap-2">
      {lead(t('At'))}
      <Input
        className={cn(short, 'w-[76px]')}
        value={time}
        onChange={(e) => setTime(e.target.value)}
        placeholder="9:00"
        aria-label={t('At')}
      />
    </div>
  )
  const picking = (
    <div className="flex flex-col gap-3">
      <Seg<Repeat>
        value={repeat}
        onChange={setRepeat}
        options={[
          { id: 'every', label: t('Every so often') },
          { id: 'daily', label: t('Every day') },
          { id: 'weekly', label: t('Every week') },
          { id: 'custom', label: t('Custom') },
        ]}
      />
      {repeat === 'every' && (
        <div className="flex items-center gap-2">
          {lead(t('Every'))}
          <Input
            className={cn(short, 'w-14')}
            value={count}
            onChange={(e) => setCount(e.target.value)}
            placeholder="1"
            aria-label={t('Every')}
          />
          <Seg<1 | 60 | 1440>
            value={unit}
            onChange={setUnit}
            options={[
              { id: 1, label: t('Minutes') },
              { id: 60, label: t('Hours') },
              { id: 1440, label: t('Days') },
            ]}
          />
        </div>
      )}
      {repeat === 'daily' && timeRow}
      {repeat === 'weekly' && (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap gap-2">
            {/* Monday first. */}
            {[1, 2, 3, 4, 5, 6, 0].map((d) => {
              const on = days.includes(d)
              return (
                <button
                  key={d}
                  type="button"
                  aria-pressed={on}
                  aria-label={dayName(d)}
                  onClick={() => setDays(on ? days.filter((x) => x !== d) : [...days, d])}
                  className={cn(
                    'h-[34px] min-w-11 rounded-lg border px-3 text-[14px] outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
                    on ? 'border-transparent bg-foreground/8 font-medium' : 'bg-background hover:bg-accent',
                  )}
                >
                  {dayName(d)}
                </button>
              )
            })}
          </div>
          {timeRow}
        </div>
      )}
      {repeat === 'custom' && (
        <Input
          className="font-mono"
          value={custom}
          onChange={(e) => setCustom(e.target.value)}
          placeholder={t('Cron expression, e.g. 0 9 * * 1-5')}
          aria-label={t('Custom')}
        />
      )}
    </div>
  )
  const times = (
    <div className="flex flex-col gap-3 border-t px-4 py-3">
      <div className="flex min-h-7 items-center gap-3">
        <span className="flex-1 text-[14px]">{probing ? t('Looks') : t('Repeats')}</span>
        <span className="truncate text-[13px] text-muted-foreground">{summary}</span>
        {probing && (
          <Button variant="outline" size="sm" onClick={() => setPacing(!pacing)}>
            {pacing ? t('Done') : t('Change')}
          </Button>
        )}
      </div>
      {(!probing || pacing) && picking}
    </div>
  )

  // ------------------------------------------------------------ what it does
  const runsOn = existing ? (existing.provider ? runsOnWords(existing, true) : existing.target) : undefined
  const foot = 'flex min-h-11 items-center gap-2 border-t px-4 py-2'
  const said = 'text-[13px] text-muted-foreground'
  const doesCard = (
    <div className="overflow-hidden rounded-xl border bg-card">
      <div className="flex px-4 py-3">
        <Seg<boolean>
          value={commanding}
          onChange={setCommanding}
          options={[
            { id: false, label: t('Start a conversation') },
            { id: true, label: t('Run a command') },
          ]}
        />
      </div>
      <div className="border-t">
        {commanding ? (
          <>
            <textarea
              value={command}
              onChange={(e) => {
                setCommand(e.target.value)
                // What the last try said was of other words.
                if (useSchedules.getState().trial !== 'running') set({ trial: null })
              }}
              spellCheck={false}
              autoCorrect="off"
              placeholder={t("A shell command, run in the project's folder")}
              aria-label={t('Run a command')}
              className="block h-[132px] w-full resize-none bg-transparent px-4 py-3 font-mono text-[13px] outline-none placeholder:text-muted-foreground/70"
            />
            {/* What it can count on, said where it is written. */}
            <p className={cn(said, 'px-4 pb-3')}>
              {t(
                "Run by sh in the project's folder, ten minutes at most. $ARIES_PROJECT_DIR is that folder; when a trigger starts it, what the event carries is in $ARIES_VAR_<NAME> and its id in $ARIES_EVENT_ID",
              )}
            </p>
            <div className={foot}>
              <SquareTerminal className="size-3.5 shrink-0 text-muted-foreground/70" />
              <span className={cn(said, 'flex-1')}>
                {t('No conversation and no model: it does the same each time, and what it prints is kept with the run')}
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={!command.trim() || trial === 'running'}
                onClick={() => void tryCommand(command, path)}
              >
                <Play />
                {t('Try it')}
              </Button>
            </div>
            {/* How the last try of it went, under the command. */}
            {trial === 'running' && (
              <div className={foot}>
                <LoaderCircle className="size-3.5 animate-spin text-muted-foreground/70" />
                <span className={said}>{t('Trying it on that computer…')}</span>
              </div>
            )}
            {trial && trial !== 'running' && (
              <div className="flex flex-col gap-2 border-t px-4 py-3">
                <div className="flex items-center gap-2">
                  <Badge tone={trial.ok ? 'success' : 'danger'}>{trial.ok ? t('Succeeded') : t('Failed')}</Badge>
                  <span className={said}>{`${(trial.tookMs / 1000).toFixed(1)}s`}</span>
                  <span className={said}>{t('A try: nothing of it is kept')}</span>
                </div>
                <pre
                  className={cn(
                    'selectable line-clamp-[14] font-mono text-[13px] leading-[18px] whitespace-pre-wrap',
                    trial.ok ? 'text-foreground' : 'text-destructive',
                  )}
                >
                  {trial.output.trim() ? trial.output : t('It printed nothing')}
                </pre>
              </div>
            )}
          </>
        ) : (
          <>
            {/* Written as it reads: Markdown edited in place, with no other view of it to switch to. */}
            <MarkdownEditor
              value={prompt}
              onChange={setPrompt}
              placeholder={t('Tell the agent what to do each time this runs…')}
              label={t('Instructions')}
              least={180}
              most={460}
              resetKey={existing?.id ?? 'new'}
            />
            {runsOn && !repicking ? (
              // Made already: what it runs on stays as it was made, until it is asked to be picked again.
              <div className={foot}>
                <Cpu className="size-3.5 text-muted-foreground/70" />
                <span className={said}>{runsOn}</span>
                {existing?.provider && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setChoice({
                        provider: existing.provider,
                        model: existing.model || undefined,
                        modeId: existing.mode || undefined,
                      })
                      setRepicking(true)
                    }}
                  >
                    {t('Change')}
                  </Button>
                )}
              </div>
            ) : (
              <div className={cn(foot, 'flex-wrap gap-0.5 px-2')}>
                <DraftPickers value={choice} onChange={setChoice} />
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )

  // --------------------------------------------------------------- where
  const session = (
    <div className="overflow-hidden rounded-xl border bg-card">
      <SettingRow
        title={t('Runs a day')}
        hint={t('The most it may start in a day, whatever starts it. Empty: no limit')}
      >
        <Input
          className={cn(short, 'w-[72px]')}
          value={limit}
          onChange={(e) => setLimit(e.target.value)}
          placeholder="∞"
          aria-label={t('Runs a day')}
        />
      </SettingRow>
      {/* A command runs in the folder itself: a worktree is a conversation's. */}
      {!commanding && !noFolder && (
        <SettingRow
          title={t('Working copy')}
          hint={t("The project's own folder, or a new worktree for each run")}
          border
        >
          <Seg<boolean>
            value={worktree}
            onChange={setWorktree}
            options={[
              { id: false, label: t('This folder') },
              { id: true, label: t('New worktree') },
            ]}
          />
        </SettingRow>
      )}
      {!commanding && (
        <>
          <SettingRow
            title={t('Cross-model subtasks')}
            hint={t('Allow this automation to delegate parallel work or reviews to other providers')}
            border
          >
            <Switch checked={allowOrch} onCheckedChange={setAllowOrch} aria-label={t('Cross-model subtasks')} />
          </SettingRow>
          {allowOrch && (
            <SettingRow
              title={t('Subtask limits')}
              hint={t('Maximum workers per run (default 4) and optional run timeout in minutes')}
              border
            >
              <div className="flex items-center gap-2">
                <Input
                  className={cn(short, 'w-[72px]')}
                  value={orchMaxWorkers}
                  onChange={(e) => setOrchMaxWorkers(e.target.value)}
                  placeholder="4"
                  aria-label={t('Max workers')}
                />
                <span className="text-[12px] text-muted-foreground">{t('workers')}</span>
                <Input
                  className={cn(short, 'w-[76px]')}
                  value={orchRunTimeoutMin}
                  onChange={(e) => setOrchRunTimeoutMin(e.target.value)}
                  placeholder="∞"
                  aria-label={t('Run timeout (min)')}
                />
                <span className="text-[12px] text-muted-foreground">{t('min')}</span>
              </div>
            </SettingRow>
          )}
        </>
      )}
    </div>
  )

  const settings = (
    <div className="mx-auto flex w-full max-w-[820px] flex-col gap-6 px-6 py-6">
      <Block title={t('Trigger')}>
        <div className="overflow-hidden rounded-xl border bg-card">
          {triggers}
          {unready && (
            <div className="flex items-center gap-2 border-t bg-warning/8 px-4 py-3">
              <TriangleAlert className="size-3.5 shrink-0 text-warning" />
              <span className="flex-1 text-[13px]">{unready}</span>
            </div>
          )}
          {paramBlocks.map((b) => (
            <ParamRows
              key={b.plugin}
              plugin={b.plugin}
              params={b.params}
              drafts={drafts}
              onDraft={(k, v) => setDrafts((d) => ({ ...d, [k]: v }))}
            />
          ))}
          {times}
        </div>
      </Block>
      <Block title={isEdit ? t('Does') : t('Instructions')}>{doesCard}</Block>
      <Block title={t('Session')}>{session}</Block>
    </div>
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {head}
      {/* Both are there and one has the room: what was typed in the settings is still there on coming back from the runs. */}
      <div className={cn('scroll-thin min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]', history && 'hidden')}>
        {settings}
      </div>
      {existing && (
        <div
          className={cn('scroll-thin min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]', !history && 'hidden')}
        >
          <div className="mx-auto w-full max-w-[820px] px-6 py-6">
            <Runs id={existing.id} skipped={live?.skipped ?? 0} />
          </div>
        </div>
      )}
    </div>
  )
}

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-[13px] font-medium text-muted-foreground">{title}</h2>
      {children}
    </section>
  )
}

function SettingRow({
  title,
  hint,
  border,
  children,
}: {
  title: string
  hint: string
  border?: boolean
  children: ReactNode
}) {
  return (
    <div className={cn('flex items-center gap-4 p-4', border && 'border-t')}>
      <div className="min-w-0 flex-1">
        <div className="text-[14px]">{title}</div>
        <div className="mt-0.5 text-[13px] text-muted-foreground">{hint}</div>
      </div>
      {children}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Its runs

/** An automation's runs, newest first. One that started a conversation is all of it to press: the conversation opens. */
function Runs({ id, skipped }: { id: string; skipped: number }) {
  const runs = useSchedules((s) => s.runs[id])
  if (!runs || runs === 'loading')
    return (
      <div className="flex h-32 items-center justify-center">
        <Spinner />
      </div>
    )
  return (
    <div className="flex flex-col gap-3">
      {skipped > 0 && (
        // What its trigger found when it began and left aside, and how to have them handled.
        <div className="flex items-center gap-2 rounded-lg bg-primary/8 px-3 py-2">
          <Info className="size-3.5 shrink-0 text-primary" />
          <span className="flex-1 text-[13px]">
            {tf(
              '{} were already waiting when this automation began, and were left: it handles what comes after. Run now handles them.',
              skipped,
            )}
          </span>
        </div>
      )}
      {runs.length === 0 ? (
        <div className="flex h-[180px] items-center justify-center rounded-lg border text-[13px] text-muted-foreground">
          {t('This automation has not run yet')}
        </div>
      ) : (
        // The last fifty: more is the conversations' own history.
        runs.slice(0, 50).map((run) => <RunEntry key={run.id} run={run} />)
      )}
    </div>
  )
}

function RunEntry({ run }: { run: ScheduleRun }) {
  // The service says `completed`; the one before it said `succeeded`.
  const [label, tone] =
    run.status === 'succeeded' || run.status === 'completed'
      ? [t('Succeeded'), 'success' as const]
      : run.status === 'failed'
        ? [t('Failed'), 'danger' as const]
        : run.status === 'canceled'
          ? [t('Canceled'), 'muted' as const]
          : [t('Running'), 'warning' as const]
  const open = async () => {
    if (!run.agentId) return
    try {
      const p = await client.request('fetch_agent_request', { agentId: run.agentId })
      const agent = agentOf(p.agent)
      if (agent) void openFromHistory(agent)
      else notify(t('That conversation is no longer listed; look in History'))
    } catch {
      notify(t('That conversation is no longer listed; look in History'))
    }
  }
  const body = (
    <div className="flex flex-col gap-1 text-left">
      <div className="flex min-h-7 items-center gap-2">
        <span className="font-mono text-[13px]">{localTime(run.started, true)}</span>
        <Badge tone={tone}>{label}</Badge>
        {took(run) && <span className="text-[13px] text-muted-foreground">{took(run)}</span>}
        {/* What caused it, in the room that is left: a long one is cut short. */}
        <span className="min-w-0 flex-1 truncate font-mono text-[13px] text-muted-foreground">{run.event ?? ''}</span>
        {run.agentId && <ChevronRight className="size-3.5 text-muted-foreground/70" />}
      </div>
      {run.error && <p className="line-clamp-3 text-[13px] leading-[18px] text-destructive">{t(run.error)}</p>}
      {/* What it said to whoever caused it. */}
      {run.replies.map(([action, words], i) => (
        <p
          key={i}
          className="line-clamp-2 text-[13px] leading-[18px]"
        >{`${action === 'react' ? '☺' : '↩'} ${words}`}</p>
      ))}
      {/* What the agent answered: usually all there is to read of a run. */}
      {run.output && (
        <p className="line-clamp-4 text-[13px] leading-[18px] whitespace-pre-wrap text-muted-foreground">
          {run.output}
        </p>
      )}
    </div>
  )
  return run.agentId ? (
    <button
      type="button"
      aria-label={t('Open conversation')}
      onClick={() => void open()}
      className="rounded-xl border bg-card px-4 py-3 outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      {body}
    </button>
  ) : (
    // One that ran a command, or never got as far as an agent: nothing to open.
    <div className="rounded-xl border bg-card px-4 py-3">{body}</div>
  )
}

// ---------------------------------------------------------------------------
// The page

/** One of the list: what starts it, its name, and where it works and on what. Its switch is its own, beside the row and not a part of it. */
function ListRow({ s, plugins, selected }: { s: Schedule; plugins: Plugin[]; selected: boolean }) {
  const event = !!s.integration || !!s.probe || !s.timed
  const place = s.cwd ? projectName(s.cwd) : ''
  const withWhat = s.command ? t('Command') : runsOnWords(s, false)
  return (
    <div className={cn('relative rounded-lg', selected ? 'bg-accent' : 'hover:bg-accent/60')}>
      <button
        type="button"
        aria-label={s.name}
        onClick={() => set({ pane: { kind: 'edit', id: s.id } })}
        className="flex w-full flex-col gap-[5px] rounded-lg p-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        {/* Clear of the switch, which lies over the row's corner. */}
        <span className="flex items-center gap-1.5 pr-11">
          {s.probeError ? (
            <TriangleAlert className="size-[13px] shrink-0 text-destructive" />
          ) : event ? (
            <Zap className="size-[13px] shrink-0 text-muted-foreground" />
          ) : (
            <CalendarClock className="size-[13px] shrink-0 text-muted-foreground" />
          )}
          <span className="min-w-0 flex-1 truncate text-[12px] text-muted-foreground">{startsWords(s, plugins)}</span>
        </span>
        <span className="truncate text-[14px] font-semibold">{s.givenName ? s.name : t('Untitled automation')}</span>
        <span className="flex items-center gap-1.5">
          {place && <Folder className="size-3 shrink-0 text-muted-foreground/70" />}
          <span className="min-w-0 flex-1 truncate text-[12px] text-muted-foreground">{place}</span>
          <span className="shrink-0 text-[12px] text-muted-foreground">{withWhat}</span>
        </span>
      </button>
      <div className="absolute top-3 right-3">
        <Switch
          checked={s.status === 'active'}
          onCheckedChange={(on) => void scheduleOp(s.id, on ? 'resume' : 'pause')}
          aria-label={tf('Turn “{}” on or off', s.name)}
        />
      </div>
    </div>
  )
}

function SchedulesPage() {
  useZh()
  const { list, error, pane, plugins } = useSchedules()
  const [filter, setFilter] = useState('')
  useEffect(() => {
    void loadSchedules()
    void loadPlugins()
  }, [])
  // An automation that came with a file someone handed on, installed on the Plugins page: opened here, filled in.
  const handed = useHandedAutomation((s) => s.automation)
  useEffect(() => {
    if (handed) openHandedAutomation(takeHandedAutomation())
  }, [handed])
  const needle = filter.trim().toLowerCase()
  const shown = (list ?? []).filter(
    (s) => !needle || s.name.toLowerCase().includes(needle) || s.prompt.toLowerCase().includes(needle),
  )
  const editing = pane.kind === 'edit' ? list?.find((s) => s.id === pane.id) : undefined

  return (
    <div className="flex h-full">
      <div className="flex w-[300px] shrink-0 flex-col border-r">
        <div className="drag h-12 shrink-0" />
        <div className="flex items-center gap-2 px-5 pt-1 pb-3">
          <h1 className="flex-1 text-[18px] font-medium">{t('Automations')}</h1>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t('New automation')}
            title={t('New automation')}
            className="no-drag text-muted-foreground"
            onClick={() => set({ pane: { kind: 'gallery' } })}
          >
            <Plus />
          </Button>
        </div>
        <div className="px-2 pb-2">
          <Input
            className="h-[34px] text-[13px]"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={t('Filter automations')}
          />
        </div>
        <div className="scroll-thin flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 pb-4">
          {error && !list && (
            <div className="flex flex-col items-start gap-2 px-2 py-4">
              <p className="text-[13px] text-destructive">{error}</p>
              <Button variant="outline" size="sm" onClick={() => void loadSchedules()}>
                {t('Try again')}
              </Button>
            </div>
          )}
          {!list && !error && (
            <div className="flex h-24 items-center justify-center">
              <Spinner />
            </div>
          )}
          {list && shown.length === 0 && (
            <p className="px-2 py-4 text-[13px] text-muted-foreground">{t('No automations yet')}</p>
          )}
          {shown.map((s) => (
            <ListRow key={s.id} s={s} plugins={plugins} selected={pane.kind === 'edit' && pane.id === s.id} />
          ))}
        </div>
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="drag h-12 shrink-0" />
        {pane.kind === 'gallery' && <Gallery />}
        {pane.kind === 'new' && <Editor key={`new-${pane.key}`} template={pane.template} />}
        {pane.kind === 'edit' && editing && <Editor key={editing.id} existing={editing} template={SCRATCH} />}
        {pane.kind === 'edit' && !editing && (list ? <Gallery /> : null)}
      </div>
    </div>
  )
}

registerPage({
  id: 'schedules',
  label: 'Automations',
  icon: <CalendarClock />,
  component: SchedulesPage,
  sidebarOrder: 30,
})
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
