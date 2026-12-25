import { folderName, type Project, type Workspace } from '@aries/core/model'
import { describe as cadenceWords, intervalWords } from './cadence'

type Json = Record<string, unknown>

const o = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {})
const s = (v: unknown, key: string): string | undefined => {
  const x = o(v)[key]
  return typeof x === 'string' ? x : undefined
}
const n = (v: unknown, key: string): number | undefined => {
  const x = o(v)[key]
  return typeof x === 'number' && Number.isFinite(x) ? x : undefined
}
const list = (v: unknown, key: string): unknown[] => {
  const x = o(v)[key]
  return Array.isArray(x) ? x : []
}
const filled = (x: string | undefined): string | undefined => (x && x.trim() ? x : undefined)
const present = <T>(x: T | null | undefined): x is T => x !== null && x !== undefined

export interface ScheduleOrchestrationPolicy {
  allowOrchestration?: boolean
  maxDepth?: number
  maxWorkers?: number
  workerTimeoutSecs?: number
  runTimeoutSecs?: number
}

export function scheduleOrchestrationOf(v: unknown): ScheduleOrchestrationPolicy | undefined {
  const orch = o(v)
  if (!Object.keys(orch).length) return undefined
  const allowOrchestration = typeof orch.allowOrchestration === 'boolean' ? orch.allowOrchestration : undefined
  const maxDepth = n(orch, 'maxDepth')
  const maxWorkers = n(orch, 'maxWorkers')
  const workerTimeoutSecs = n(orch, 'workerTimeoutSecs')
  const runTimeoutSecs = n(orch, 'runTimeoutSecs')
  return {
    ...(allowOrchestration !== undefined ? { allowOrchestration } : {}),
    ...(maxDepth !== undefined ? { maxDepth } : {}),
    ...(maxWorkers !== undefined ? { maxWorkers } : {}),
    ...(workerTimeoutSecs !== undefined ? { workerTimeoutSecs } : {}),
    ...(runTimeoutSecs !== undefined ? { runTimeoutSecs } : {}),
  }
}

export interface Schedule {
  id: string
  name: string
  givenName: string
  prompt: string
  status: string
  nextRun?: string
  lastRun?: string
  expression: string
  when: string
  timed: boolean
  cwd: string
  worktree: boolean
  provider: string
  model: string
  mode: string
  target: string
  dailyLimit?: number
  runsToday: number
  command: string
  integration: string
  trigger: string
  triggerOptions: [string, string][]
  plugin: string
  template: string
  options: [string, string][]
  probe: string
  reply: string
  skipped: number
  probeError?: string
  orchestration?: ScheduleOrchestrationPolicy
}

const said = (v: unknown, key: string): [string, string][] =>
  Object.entries(o(o(v)[key])).filter((e): e is [string, string] => typeof e[1] === 'string')

export function scheduleOf(v: unknown): Schedule | null {
  const id = s(v, 'id')
  if (!id) return null
  const cadence = o(o(v).cadence)
  const config = o(o(o(v).target).config)
  const expression =
    s(cadence, 'type') === 'every' ? `every:${n(cadence, 'everyMs') ?? 0}` : (s(cadence, 'expression') ?? '')
  const timed = Object.keys(cadence).length > 0
  const cwd = s(config, 'cwd') ?? ''
  const provider = s(config, 'provider') ?? ''
  const command = s(v, 'command') ?? ''
  const isAgent = s(o(v).target, 'type') === 'new-agent'
  return {
    id,
    name: filled(s(v, 'name')) ?? 'Untitled automation',
    givenName: s(v, 'name') ?? '',
    prompt: s(v, 'prompt') ?? '',
    status: s(v, 'status') ?? '',
    nextRun: filled(s(v, 'nextRunAt')),
    lastRun: filled(s(v, 'lastRunAt')),
    expression,
    when: !timed
      ? s(v, 'integration')
        ? `When ${s(v, 'integration')} says so`
        : 'When told'
      : s(cadence, 'type') === 'every'
        ? intervalWords(n(cadence, 'everyMs') ?? 0)
        : cadenceWords(expression),
    timed,
    cwd,
    worktree: s(config, 'isolation') === 'worktree',
    provider,
    model: s(config, 'model') ?? '',
    mode: s(config, 'modeId') ?? '',
    target: !isAgent
      ? 'An existing agent'
      : command.trim()
        ? `Command in ${folderName(cwd)}`
        : `New ${provider || 'agent'} agent in ${folderName(cwd)}`,
    dailyLimit: (n(v, 'dailyLimit') ?? 0) > 0 ? n(v, 'dailyLimit') : undefined,
    runsToday: n(v, 'runsToday') ?? 0,
    command,
    integration: s(v, 'integration') ?? '',
    trigger: s(v, 'trigger') ?? '',
    triggerOptions: said(v, 'triggerOptions'),
    plugin: s(v, 'plugin') ?? '',
    template: s(v, 'template') ?? '',
    options: said(v, 'options'),
    probe: s(v, 'probe') ?? '',
    reply: s(v, 'reply') ?? '',
    skipped: list(v, 'skipped').length,
    probeError: filled(s(v, 'probeError')),
    orchestration: scheduleOrchestrationOf(o(v).orchestration),
  }
}

export interface ScheduleRun {
  id: string
  started: string
  ended?: string
  status: string
  agentId?: string
  workspaceId?: string
  output?: string
  error?: string
  event?: string
  replies: [string, string][]
}

export function runOf(v: unknown): ScheduleRun | null {
  const id = filled(s(v, 'id'))
  if (!id) return null
  return {
    id,
    started: filled(s(v, 'startedAt')) ?? s(v, 'scheduledFor') ?? '',
    ended: filled(s(v, 'endedAt')),
    status: s(v, 'status') ?? '',
    agentId: filled(s(v, 'agentId')),
    workspaceId: filled(s(v, 'workspaceId')),
    output: filled(s(v, 'output')?.trim()),
    error: filled(s(v, 'error')),
    event: filled(s(o(o(v).event).vars, 'url')) ?? filled(s(o(v).event, 'id')),
    replies: list(v, 'replies')
      .map((r): [string, string] | null => {
        const action = s(r, 'action')
        const text = s(r, 'text')
        return action !== undefined && text !== undefined ? [action, text] : null
      })
      .filter(present),
  }
}

export function took(run: ScheduleRun): string | undefined {
  if (!run.ended) return undefined
  const ms = Date.parse(run.ended) - Date.parse(run.started)
  if (!Number.isFinite(ms) || ms < 0) return undefined
  const sec = Math.round(ms / 1000)
  if (sec < 60) return `${sec}s`
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${sec % 60}s`
  return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`
}

export interface PluginChoice {
  value: string
  label: string
  hint: string
}

export interface PluginParamGuide {
  commands: { label: string; command: string; when?: 'missing' | 'installed' | 'always' }[]
  docsUrl: string
  docsLabel: string
  installLabel: string
  removeLabel: string
}

export interface PluginParam {
  name: string
  label: string
  secret: boolean
  optional: boolean
  value: string
  filled: boolean
  kind: string
  hint: string
  options: PluginChoice[]
  changed: boolean
  dynamic: boolean
  checkable: boolean
  installable: boolean
  removable: boolean
  guide?: PluginParamGuide
  of: { kind: 'own' } | { kind: 'trigger' | 'automation'; id: string }
}

export const paramKey = (p: PluginParam): string => (p.of.kind === 'own' ? p.name : `${p.of.kind}/${p.name}`)

export interface Plugin {
  id: string
  kind: 'plugin' | 'integration'
  name: string
  description: string
  version: string
  git: boolean
  builtin: boolean
  from: string
  enabled: boolean
  error?: string
  setup: boolean
  setupLabel: string
  account?: string
  uses: number
  active: number
  params: PluginParam[]
  requires: { id: string; name: string; installed: boolean; ready: boolean }[]
  automations: PluginAutomation[]
  triggers: PluginTrigger[]
  skills: { name: string; description: string }[]
  mcp: string[]
  color: string
  icon: string
}

export interface PluginTrigger {
  id: string
  label: string
  description: string
  everyMs: number
  params: PluginParam[]
}

export interface PluginAutomation {
  id: string
  name: string
  description: string
  category: string
  integration: string
  trigger: string
  prompt: string
  params: PluginParam[]
  orchestration?: ScheduleOrchestrationPolicy
}

function guideOf(v: unknown): PluginParamGuide | undefined {
  if (!v || typeof v !== 'object') return undefined
  const commands = list(v, 'commands')
    .map((c) => {
      const rawWhen = s(c, 'when')
      const when: 'missing' | 'installed' | 'always' | undefined =
        rawWhen === 'missing' || rawWhen === 'installed' || rawWhen === 'always' ? rawWhen : undefined
      return {
        label: s(c, 'label') ?? '',
        command: s(c, 'command') ?? '',
        ...(when ? { when } : {}),
      }
    })
    .filter((c) => c.command)
  const rawUrl = s(v, 'docsUrl') ?? ''
  const docsUrl = rawUrl.startsWith('https://') ? rawUrl : ''
  const docsLabel = s(v, 'docsLabel') ?? ''
  const installLabel = s(v, 'installLabel') ?? ''
  const removeLabel = s(v, 'removeLabel') ?? ''
  if (!commands.length && !docsUrl && !installLabel && !removeLabel) return undefined
  return { commands, docsUrl, docsLabel, installLabel, removeLabel }
}

function paramOf(v: unknown, of: PluginParam['of'] = { kind: 'own' }): PluginParam {
  return {
    name: s(v, 'name') ?? '',
    label: filled(s(v, 'label')) ?? s(v, 'name') ?? '',
    secret: o(v).secret === true,
    optional: o(v).optional === true,
    value: s(v, 'value') ?? '',
    filled: o(v).filled === true,
    kind: s(v, 'type') ?? 'text',
    hint: s(v, 'hint') ?? '',
    options: list(v, 'options')
      .map((c) => ({
        value: s(c, 'value') ?? '',
        label: s(c, 'label') ?? s(c, 'value') ?? '',
        hint: s(c, 'hint') ?? '',
      }))
      .filter((c) => c.value),
    changed: o(v).changed === true,
    dynamic: o(v).dynamic === true,
    checkable: o(v).checkable === true,
    installable: o(v).installable === true,
    removable: o(v).removable === true,
    guide: guideOf(o(v).guide),
    of,
  }
}

export function pluginOf(v: unknown): Plugin | null {
  const id = s(v, 'id')
  if (!id) return null
  return {
    id,
    kind: s(v, 'kind') === 'plugin' ? 'plugin' : 'integration',
    name: filled(s(v, 'name')) ?? id,
    description: s(v, 'description') ?? '',
    version: s(v, 'version') ?? '',
    git: s(v, 'source') === 'git',
    builtin: s(v, 'source') === 'builtin',
    from: s(v, 'from') ?? '',
    enabled: o(v).enabled !== false,
    error: filled(s(v, 'error')),
    setup: typeof o(v).setup === 'string',
    setupLabel: s(v, 'setupLabel') ?? '',
    account: filled(s(v, 'account')),
    uses: n(v, 'uses') ?? 0,
    active: n(v, 'active') ?? 0,
    params: list(v, 'params').map((p) => paramOf(p)),
    requires: list(v, 'requires').map((r) => ({
      id: s(r, 'id') ?? '',
      name: filled(s(r, 'name')) ?? s(r, 'id') ?? '',
      installed: o(r).installed === true,
      ready: o(r).ready === true,
    })),
    automations: list(v, 'automations').map((a) => ({
      id: s(a, 'id') ?? '',
      name: s(a, 'name') ?? '',
      description: s(a, 'description') ?? '',
      category: s(a, 'category') ?? '',
      integration: s(o(a).trigger, 'integration') ?? '',
      trigger: s(o(a).trigger, 'id') ?? '',
      prompt: s(a, 'prompt') ?? '',
      params: list(a, 'params').map((p) => paramOf(p, { kind: 'automation', id: s(a, 'id') ?? '' })),
      orchestration: scheduleOrchestrationOf(o(a).orchestration),
    })),
    triggers: list(v, 'triggers').map((t) => ({
      id: s(t, 'id') ?? '',
      label: filled(s(t, 'label')) ?? s(t, 'id') ?? '',
      description: s(t, 'description') ?? '',
      everyMs: n(t, 'everyMs') ?? 0,
      params: list(t, 'params').map((p) => paramOf(p, { kind: 'trigger', id: s(t, 'id') ?? '' })),
    })),
    skills: list(v, 'skills').map((k) => ({ name: s(k, 'name') ?? '', description: s(k, 'description') ?? '' })),
    mcp: list(v, 'mcp').filter((x): x is string => typeof x === 'string'),
    color: s(v, 'color') ?? '',
    icon: s(v, 'icon') ?? '',
  }
}

export function awayOf(payload: unknown): { id: string; name: string; kind: Plugin['kind'] }[] {
  return list(payload, 'away')
    .map((a) => {
      const id = s(a, 'id')
      return id
        ? {
            id,
            name: filled(s(a, 'name')) ?? id,
            kind: s(a, 'kind') === 'plugin' ? ('plugin' as const) : ('integration' as const),
          }
        : null
    })
    .filter(present)
}

export interface HandedFile {
  token: string
  name: string
  packages: {
    id: string
    kind: Plugin['kind']
    name: string
    description: string
    included: boolean
    here: boolean
    builtin: boolean
  }[]
  settings: { whose: string; label: string; secret: boolean }[]
  automation?: string
}

export function handedFileOf(payload: unknown): HandedFile | null {
  const about = o(payload).about
  const token = s(payload, 'token')
  if (!token || !about || typeof about !== 'object') return null
  return {
    token,
    name: s(about, 'name') ?? '',
    packages: list(about, 'packages').map((p) => ({
      id: s(p, 'id') ?? '',
      kind: s(p, 'kind') === 'plugin' ? ('plugin' as const) : ('integration' as const),
      name: s(p, 'name') ?? '',
      description: s(p, 'description') ?? '',
      included: o(p).included === true,
      here: s(p, 'here') !== 'no',
      builtin: s(p, 'here') === 'builtin',
    })),
    settings: list(about, 'settings').map((v) => ({
      whose: s(v, 'packageName') ?? '',
      label: s(v, 'label') ?? '',
      secret: o(v).secret === true,
    })),
    automation: filled(s(o(about).automation, 'name')),
  }
}

export const pluginNeeds = (p: Plugin): string[] => p.params.filter((x) => !x.filled && !x.optional).map((x) => x.label)

export function pluginStanding(p: Plugin): { label: string; tone: 'muted' | 'danger' | 'warning' | 'success' } {
  if (!p.enabled) return { label: 'Turned off', tone: 'muted' }
  if (p.error) return { label: 'Cannot be read', tone: 'danger' }
  if (pluginNeeds(p).length) return { label: 'Needs settings', tone: 'warning' }
  if (p.setup && !p.account) return { label: 'Needs setting up', tone: 'warning' }
  if (p.kind === 'plugin') {
    return p.requires.every((r) => r.ready)
      ? { label: 'Ready', tone: 'success' }
      : { label: 'Needs an integration', tone: 'warning' }
  }
  return { label: 'Connected', tone: 'success' }
}

export {
  type AccountQuotaSummary,
  accountQuotaSummary,
  accountSummaryLeft,
  compactWindowParts,
  familyDisplayName,
  groupUsageByFamily,
  inferUsageFamily,
  limitWindow,
  type ProviderUsage,
  sortUsageWindows,
  type UsageColumn,
  type UsageFamilyGroup,
  usageOf,
  type UsageWindow,
  windowCadenceSeconds,
  windowEffectiveUsed,
  windowMatchesModel,
  windowRemainingPct,
} from '@aries/core/usage'

export function resetsIn(at: string | undefined, now = Date.now()): string | undefined {
  if (!at) return undefined
  const when = Date.parse(at)
  if (!Number.isFinite(when)) return undefined
  const mins = Math.round((when - now) / 60_000)
  if (mins <= 0) return 'Resets now'
  if (mins < 60) return `Resets in ${mins}m`
  if (mins < 24 * 60) return `Resets in ${Math.floor(mins / 60)}h ${mins % 60}m`
  const date = new Date(when)
  return `Resets ${date.toLocaleDateString(undefined, { weekday: 'short' })} ${date.getHours()}:${String(date.getMinutes()).padStart(2, '0')}`
}

export interface RecentSession {
  provider: string
  providerLabel: string
  handle: string
  cwd: string
  title: string
  lastActivity: string
}

export function sessionOf(v: unknown): RecentSession | null {
  const provider = s(v, 'providerId')
  const handle = s(v, 'providerHandleId')
  if (!provider || !handle) return null
  return {
    provider,
    providerLabel: s(v, 'providerLabel') ?? provider,
    handle,
    cwd: s(v, 'cwd') ?? '',
    title:
      filled(s(v, 'title')) ??
      filled(s(v, 'lastPromptPreview')) ??
      filled(s(v, 'firstPromptPreview')) ??
      'Untitled session',
    lastActivity: s(v, 'lastActivityAt') ?? '',
  }
}

export interface ImportProject {
  path: string
  title: string
  git: boolean
  repository?: string
  remoteKey?: string
  lastActivity: string
  sources: string[]
  sessions: RecentSession[]
}

export function importProjectsOf(payload: unknown): ImportProject[] {
  return list(payload, 'projects')
    .map((p): ImportProject | null => {
      const path = s(p, 'path')
      if (!path) return null
      return {
        path,
        title: filled(s(p, 'title')) ?? folderName(path),
        git: o(p).git === true,
        repository: filled(s(p, 'repository')),
        remoteKey: filled(s(p, 'remoteKey')),
        lastActivity: s(p, 'lastActivityAt') ?? '',
        sources: list(p, 'sources').filter((x): x is string => typeof x === 'string'),
        sessions: list(p, 'sessions').map(sessionOf).filter(present),
      }
    })
    .filter(present)
}

export function importDefaults(projects: ImportProject[], known: string[], now = Date.now()): Set<string> {
  const fresh = projects.filter((p) => !known.includes(p.path))
  const recent = fresh.filter((p) => {
    const at = Date.parse(p.lastActivity)
    return Number.isFinite(at) && now - at < 14 * 86_400_000
  })
  return new Set((recent.length ? recent : fresh.length ? fresh : projects).map((p) => p.path))
}

export { type Diagnostic, type Login, methodLabel, parseDiagnostic } from '@aries/core/diagnostic'

const newestFirst = (a: Workspace, b: Workspace) => b.activityAt.localeCompare(a.activityAt)

export function sidebarWorkspaces(
  projects: Record<string, Project>,
  workspaces: Record<string, Workspace>,
): Workspace[] {
  const live = Object.values(workspaces).filter((w) => !w.archiving)
  const pinned = live.filter((w) => w.pinned).sort(newestFirst)
  const groups = Object.values(projects)
    .map((project) => live.filter((w) => w.projectId === project.id && !w.pinned).sort(newestFirst))
    .sort((a, b) => (b[0]?.activityAt ?? '').localeCompare(a[0]?.activityAt ?? ''))
  return [...pinned, ...groups.flat()]
}

export function workspaceOwnName(w: Workspace): string {
  const name = w.name.trim()
  const project = w.projectName || folderName(w.projectRoot)
  const made = name.endsWith(`/${w.id.slice(0, 12)}`)
  return name && !made && name !== w.branch && name !== project ? name : ''
}

export function dateGroup(iso: string, now = new Date()): string {
  const at = new Date(iso)
  if (!Number.isFinite(at.getTime())) return 'Older'
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const days = Math.round((day(now) - day(at)) / 86_400_000)
  if (days <= 0) return 'Today'
  if (days === 1) return 'Yesterday'
  if (days < 7) return 'Previous 7 days'
  if (days < 30) return 'Previous 30 days'
  return at.toLocaleDateString('en-US', {
    month: 'long',
    year: at.getFullYear() === now.getFullYear() ? undefined : 'numeric',
  })
}
