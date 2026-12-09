// The service's records these pages show (schedules, plugins, usage,
// sessions to import, provider diagnostics), read leniently from the JSON
// as `lib/model.ts` reads the rest.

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

// ---------------------------------------------------------------------------
// Schedules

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
  /** Its name, or "Untitled automation". */
  name: string
  /** The name as given; empty when it has none. */
  givenName: string
  prompt: string
  /** `active` | `paused` | `completed` */
  status: string
  nextRun?: string
  lastRun?: string
  /** A cron expression, or `every:<ms>`, as the form takes it. */
  expression: string
  /** When it runs, in words. */
  when: string
  /** Whether it runs at times of its own (else only when told or triggered). */
  timed: boolean
  /** Where a new agent of it starts, and whether in a worktree of its own. */
  cwd: string
  worktree: boolean
  provider: string
  model: string
  mode: string
  /** What it runs as, in words. */
  target: string
  dailyLimit?: number
  runsToday: number
  command: string
  /** The integration whose trigger starts it; empty without. */
  integration: string
  /** Which of that integration's triggers, and what it says for what the trigger asks. */
  trigger: string
  triggerOptions: [string, string][]
  /** The plugin it was made from, and which of its automations; empty for one of the user's own. */
  plugin: string
  template: string
  /** What it says for what that automation asks. */
  options: [string, string][]
  /** Its probe and reply scripts; empty without. */
  probe: string
  reply: string
  /** What its trigger found when it began, left aside: a run asked for by hand takes them. */
  skipped: number
  probeError?: string
  /** Optional cross-provider orchestration guardrails (`schedule["orchestration"]`). */
  orchestration?: ScheduleOrchestrationPolicy
}

/** A JSON object of strings as pairs (`triggerOptions`, `options`). */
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
  /** `running` | `succeeded` | `failed` | `canceled` */
  status: string
  agentId?: string
  workspaceId?: string
  /** What the agent answered last, when the run ended with an answer. */
  output?: string
  error?: string
  /** The event that caused it: the address it is about, else its id. */
  event?: string
  /** What its agent said to whoever caused it: `reply`/`react`, and the words. */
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

/** How long a run took: `42s`, `3m 5s`, `1h 2m`. */
export function took(run: ScheduleRun): string | undefined {
  if (!run.ended) return undefined
  const ms = Date.parse(run.ended) - Date.parse(run.started)
  if (!Number.isFinite(ms) || ms < 0) return undefined
  const sec = Math.round(ms / 1000)
  if (sec < 60) return `${sec}s`
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${sec % 60}s`
  return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`
}

// ---------------------------------------------------------------------------
// Plugins and integrations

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
  /** Never sent here: only whether it has a value (`filled`). */
  secret: boolean
  optional: boolean
  value: string
  filled: boolean
  /** `text`, `switch` (`yes`/`no`) or `multi` (some of its choices, commas between). */
  kind: string
  hint: string
  options: PluginChoice[]
  /** Set on this computer, over what its manifest gives. */
  changed: boolean
  /** More choices come from the host when asked (`plugin/options`). */
  dynamic: boolean
  /** Readiness/install state can be checked on the host (`plugin/param-check`). */
  checkable: boolean
  /** Dependency can be installed explicitly on the host (`plugin/param-action`). */
  installable: boolean
  /** Dependency can be removed explicitly on the host (`plugin/param-action`). */
  removable: boolean
  /** Optional copyable install/setup commands and documentation link. */
  guide?: PluginParamGuide
  /** Whose it is to say: the plugin's own, or each automation's, for a trigger or a plugin's automation (by its id). */
  of: { kind: 'own' } | { kind: 'trigger' | 'automation'; id: string }
}

/** What a parameter is kept under while the automation editor has it: a trigger's and an automation's may be called the same. */
export const paramKey = (p: PluginParam): string => (p.of.kind === 'own' ? p.name : `${p.of.kind}/${p.name}`)

export interface Plugin {
  id: string
  kind: 'plugin' | 'integration'
  name: string
  description: string
  version: string
  /** Installed from a git address, so it can be updated from there. */
  git: boolean
  /** It comes with Aries: there without being installed. */
  builtin: boolean
  /** An integration a plugin brought: that plugin's id. */
  from: string
  enabled: boolean
  error?: string
  /** It has a setup to run once (a sign-in), and what it calls that. */
  setup: boolean
  setupLabel: string
  /** Whose it is set up as; none while it is not. */
  account?: string
  uses: number
  active: number
  params: PluginParam[]
  requires: { id: string; name: string; installed: boolean; ready: boolean }[]
  automations: PluginAutomation[]
  triggers: PluginTrigger[]
  skills: { name: string; description: string }[]
  mcp: string[]
  /** `#rrggbb`, empty without. */
  color: string
  /** A `data:` address, empty without. */
  icon: string
}

/** Something an integration watches for, which an automation can start on. */
export interface PluginTrigger {
  id: string
  label: string
  description: string
  /** How often it suggests looking (0: it does not say). */
  everyMs: number
  /** What each automation on it says for itself. */
  params: PluginParam[]
}

/** An automation a plugin brings: what an automation made from it begins as. */
export interface PluginAutomation {
  id: string
  name: string
  description: string
  /** `review`, or anything else for upkeep. */
  category: string
  /** The trigger that starts it: an integration's, and which; empty for one on its times alone. */
  integration: string
  trigger: string
  prompt: string
  params: PluginParam[]
  /** Optional default cross-provider orchestration policy from the plugin manifest. */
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

/** The ones that come with Aries and were put away: they can come back. */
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

/** What a file someone handed on holds (a `.aries`), as the service read it (`plugin/unpack`). */
export interface HandedFile {
  /** What it is installed by, once that is asked. */
  token: string
  name: string
  packages: {
    id: string
    kind: Plugin['kind']
    name: string
    description: string
    /** Its folder is in the file: installing puts it here. */
    included: boolean
    /** One of its id is here already; and whether that one comes with Aries. */
    here: boolean
    builtin: boolean
  }[]
  /** The settings it fills in: whose, which, and whether a secret. */
  settings: { whose: string; label: string; secret: boolean }[]
  /** The automation that comes with it, by name. */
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

/** Its parameters nobody has filled in, by their labels. */
export const pluginNeeds = (p: Plugin): string[] => p.params.filter((x) => !x.filled && !x.optional).map((x) => x.label)

/** How it stands, as its card says first, and in which tone. */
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

// ---------------------------------------------------------------------------
// Usage

export interface UsageWindow {
  id: string
  label: string
  /** Used, in percent; none when not reported. */
  used?: number
  resetsAt?: string
}

export interface ProviderUsage {
  id: string
  name: string
  plan?: string
  error?: string
  /** The CLI to update before its limits can be read (an Antigravity too old to say them). */
  updateProgram?: string
  windows: UsageWindow[]
}

/** The provider's window of `seconds` (`5h`, `week`), its used percentage and when it resets. */
export function limitWindow(
  p: ProviderUsage,
  seconds: number,
  now = Date.now(),
): { pct: number; resets?: number } | null {
  const length = (id: string, label: string) => {
    const s = `${id} ${label}`.toLowerCase()
    if (/five_hour|5h|5-hour|session/.test(s)) return 5 * 3600
    if (/week|seven_day|7d/.test(s)) return 7 * 86_400
    return null
  }
  const w = p.windows
    .filter((x) => x.used !== undefined && length(x.id, x.label) === seconds)
    .sort((a, b) => a.id.length - b.id.length)[0]
  if (!w || w.used === undefined) return null
  const resets = w.resetsAt ? Date.parse(w.resetsAt) : Number.NaN
  // Past its reset, the reading is of the window before (one kept while the provider could not be asked again):
  // nothing of this one is known to be used yet.
  if (Number.isFinite(resets) && resets <= now) return { pct: 0 }
  return { pct: w.used, resets: Number.isFinite(resets) ? resets : undefined }
}

export function usageOf(payload: unknown): ProviderUsage[] {
  return list(payload, 'providers')
    .map((p): ProviderUsage | null => {
      const name = filled(s(p, 'displayName')) ?? s(p, 'providerId')
      if (!name) return null
      return {
        id: s(p, 'providerId') ?? name,
        name,
        plan: filled(s(p, 'planLabel')),
        error: filled(s(p, 'error')),
        updateProgram: filled(s(p, 'updateProgram')),
        windows: list(p, 'windows')
          .map((w): UsageWindow | null => {
            const label = s(w, 'label')
            if (!label) return null
            const used =
              n(w, 'usedPct') ?? (n(w, 'remainingPct') !== undefined ? 100 - n(w, 'remainingPct')! : undefined)
            return { id: s(w, 'id') ?? label, label, used, resetsAt: filled(s(w, 'resetsAt')) }
          })
          .filter(present),
      }
    })
    .filter(present)
}

/** "Resets in 3h 20m", "Resets Mon 9:00", or nothing when unknown or past. */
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

// ---------------------------------------------------------------------------
// Sessions to import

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

/**
 * What the Import projects dialog picks to begin with (the Import page picks
 * none): the folders not yet in Aries used in the last two weeks; else all
 * those not in Aries; else all.
 */
export function importDefaults(projects: ImportProject[], known: string[], now = Date.now()): Set<string> {
  const fresh = projects.filter((p) => !known.includes(p.path))
  const recent = fresh.filter((p) => {
    const at = Date.parse(p.lastActivity)
    return Number.isFinite(at) && now - at < 14 * 86_400_000
  })
  return new Set((recent.length ? recent : fresh.length ? fresh : projects).map((p) => p.path))
}

// ---------------------------------------------------------------------------
// Provider diagnostics

/** The account a provider is signed in with. */
export interface Login {
  signedIn: boolean
  /** `authenticated`, `unauthenticated` or `unknown`, when reported. */
  status?: string
  method?: string
  email?: string
  /** Readable already: `Max 20x`. */
  plan?: string
  /** The day it expires: `2026-11-29`. */
  expires?: string
  /** Where the CLI keeps its sign-in (`/Users/me/.claude`). */
  configDir?: string
}

/** What `provider_diagnostic_request` tells about a provider. */
export interface Diagnostic {
  version?: string
  /** The program the service runs. */
  path?: string
  /** The folder the CLI keeps its files in. */
  files?: string
  endpoint?: string
  login?: Login
  error?: string
  /** The whole text, for the details. */
  text: string
}

/** Reads a diagnostic: a title line, then `  Label: value` rows whose value may run over more lines. */
export function parseDiagnostic(text: string): Diagnostic {
  const rows: [string, string][] = []
  const lines = text.split('\n')
  for (const line of lines.slice(1)) {
    const m = /^ {2}([A-Z][A-Za-z0-9 -]*):\s?(.*)$/.exec(line)
    if (m) rows.push([m[1], m[2]])
    else if (rows.length) rows[rows.length - 1][1] += `\n${line}`
  }
  const get = (label: string) => rows.find(([l]) => l === label)?.[1]
  const firstLine = (v: string | undefined) => v?.split('\n')[0].trim() ?? ''
  const pathLike = (p: string) => (p.startsWith('/') || p.includes(':\\') ? p : undefined)
  const version = firstLine(get('Version'))
  // A row-less text says why on its second line: "Not installed on this host".
  const plain = rows.length === 0 ? lines.slice(1).join(' ').trim() : ''
  return {
    version: version && version !== 'unknown' && version !== 'did not answer' ? cleanVersion(version) : undefined,
    path: pathLike(firstLine(get('Resolved path') ?? get('Binary'))),
    files: pathLike(firstLine(get('Files'))),
    endpoint: filled(firstLine(get('Endpoint'))),
    login: parseLogin(get('Auth')),
    error: filled(get('Error')?.trim()) ?? filled(plain),
    text,
  }
}

/** The number out of `2.1.321 (Claude Code)`, `codex-cli 0.163.0`, `opencode v2.0.25`. */
function cleanVersion(v: string): string {
  return (
    v
      .split(/\s+/)
      .map((w) => w.replace(/^v/, ''))
      .find((w) => /^\d/.test(w) && w.includes('.')) ?? v
  )
}

function parseLogin(value: string | undefined): Login | undefined {
  if (!value) return undefined
  let json: unknown
  try {
    json = JSON.parse(value.trim())
  } catch {
    return undefined
  }
  const signedIn = o(json).loggedIn
  if (typeof signedIn !== 'boolean') return undefined
  const t = (k: string) => filled(s(json, k)?.trim())
  const plan = t('planTier') ?? t('subscriptionType')
  const words = plan?.replace(/[_-]/g, ' ')
  return {
    signedIn,
    status: t('authStatus'),
    method: t('authMethod'),
    email: t('email')?.includes('@') ? t('email') : undefined,
    plan: words ? words.charAt(0).toUpperCase() + words.slice(1) : undefined,
    expires: /^\d{4}-\d{2}-\d{2}/.test(t('loginExpiresAt') ?? '') ? t('loginExpiresAt')!.slice(0, 10) : undefined,
    configDir: t('configDirectory'),
  }
}

export function methodLabel(method: string | undefined): string | undefined {
  switch (method) {
    case 'claude.ai':
      return 'Claude account'
    case 'chatgpt':
      return 'ChatGPT account'
    case 'api_key':
    case 'apiKey':
      return 'API key'
    case 'oauth-personal':
      return 'Google account'
    case 'gemini-api-key':
      return 'Gemini API key'
    case 'oauth-business':
      return 'Gemini Enterprise'
    case 'agent-platform':
      return 'Agent Platform'
    // Grok Build's, as `grok models` says it.
    case 'grok.com':
      return 'Grok account'
    case 'xai-api-key':
      return 'xAI API key'
    case 'deployment-key':
      return 'Deployment key'
    default:
      return method
  }
}

// ---------------------------------------------------------------------------
// The sidebar's order, for ⌘1–9 and the palette

const newestFirst = (a: Workspace, b: Workspace) => b.activityAt.localeCompare(a.activityAt)

/** The workspaces as the sidebar lists them: pinned, then each project's (the busiest project first), newest first. */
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

export function workspaceTitle(w: Workspace): string {
  return w.name || w.branch || w.projectName || 'Workspace'
}

/** Which stretch of time a date falls in, as a list groups by: Today, Yesterday, …, a month. */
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
