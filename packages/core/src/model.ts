// The service's records as this client reads them. The wire contract is
// append-only (new fields and values come without notice), so everything is
// read leniently from the JSON and what is not known is left alone.

type Json = Record<string, unknown>

const str = (v: unknown, key: string): string | undefined => {
  const x = (v as Json | null)?.[key]
  return typeof x === 'string' ? x : undefined
}
const num = (v: unknown, key: string): number | undefined => {
  const x = (v as Json | null)?.[key]
  return typeof x === 'number' ? x : undefined
}
const bool = (v: unknown, key: string): boolean | undefined => {
  const x = (v as Json | null)?.[key]
  return typeof x === 'boolean' ? x : undefined
}
const arr = (v: unknown, key: string): unknown[] => {
  const x = (v as Json | null)?.[key]
  return Array.isArray(x) ? x : []
}
const obj = (v: unknown, key: string): Json | undefined => {
  const x = (v as Json | null)?.[key]
  return x && typeof x === 'object' && !Array.isArray(x) ? (x as Json) : undefined
}
const isSet = (v: unknown, key: string): boolean => {
  const x = (v as Json | null)?.[key]
  return x !== undefined && x !== null
}

export function folderName(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  return trimmed.slice(trimmed.lastIndexOf('/') + 1) || path
}

export interface Project {
  id: string
  name: string
  rootPath: string
  /** `git` | `non_git` | `directory` */
  kind: string
}

export function projectOf(v: unknown): Project | null {
  const id = str(v, 'projectId')
  if (!id) return null
  const rootPath = str(v, 'projectRootPath') ?? ''
  return { id, rootPath, name: str(v, 'projectDisplayName') || folderName(rootPath), kind: str(v, 'projectKind') ?? '' }
}

export interface Workspace {
  id: string
  projectId: string
  projectName: string
  projectRoot: string
  name: string
  directory: string
  /** `local_checkout` | `worktree` | `directory` | `checkout` */
  kind: string
  /** `needs_input` | `failed` | `running` | `attention` | `done` */
  status: string
  branch?: string
  additions: number
  deletions: number
  activityAt: string
  pinned: boolean
  archiving: boolean
  /** Its labels' names (`workspace.label.*`): dots on its row. */
  labels?: string[]
  /** Its scripts and services (`paseo.json`), as sent: read by `features/review`. */
  scripts: unknown[]
}

export function workspaceOf(v: unknown): Workspace | null {
  const id = str(v, 'id')
  if (!id) return null
  const projectRoot = str(v, 'projectRootPath') ?? ''
  const diff = obj(v, 'diffStat')
  const git = obj(v, 'gitRuntime')
  return {
    id,
    projectId: str(v, 'projectId') ?? '',
    projectName: str(v, 'projectDisplayName') ?? '',
    projectRoot,
    name: str(v, 'name') ?? '',
    directory: str(v, 'workspaceDirectory') ?? projectRoot,
    kind: str(v, 'workspaceKind') ?? '',
    status: str(v, 'status') ?? '',
    branch: str(git, 'currentBranch'),
    additions: num(diff, 'additions') ?? 0,
    deletions: num(diff, 'deletions') ?? 0,
    activityAt: str(v, 'activityAt') ?? '',
    pinned: isSet(v, 'pinnedAt'),
    archiving: isSet(v, 'archivingAt'),
    labels: arr(v, 'labels').filter((l): l is string => typeof l === 'string'),
    scripts: arr(v, 'scripts'),
  }
}

/** A choice: a mode, a thinking level. */
export interface Opt {
  id: string
  label: string
  description: string
}

function optOf(v: unknown): Opt | null {
  const id = str(v, 'id')
  if (!id) return null
  return { id, label: str(v, 'label') || id, description: str(v, 'description') ?? '' }
}
const opts = (v: unknown, key: string): Opt[] =>
  arr(v, key)
    .map(optOf)
    .filter((o): o is Opt => !!o)

/** An agent's switch (Claude's fast mode) or choice, as the service lists it. */
export interface Feature {
  id: string
  label: string
  description: string
  /** `toggle`: on or off; `select`: one of `options`. */
  type: 'toggle' | 'select'
  value: boolean | string | null
  options: Opt[]
}

export function featureOf(v: unknown): Feature | null {
  const id = str(v, 'id')
  const type = str(v, 'type')
  if (!id || (type !== 'toggle' && type !== 'select')) return null
  return {
    id,
    label: str(v, 'label') || id,
    description: str(v, 'description') || str(v, 'tooltip') || '',
    type,
    value: type === 'toggle' ? (bool(v, 'value') ?? false) : (str(v, 'value') ?? null),
    options: opts(v, 'options'),
  }
}

export const featuresOf = (v: unknown, key = 'features'): Feature[] =>
  arr(v, key)
    .map(featureOf)
    .filter((f): f is Feature => !!f)

export interface Model {
  id: string
  label: string
  description: string
  isDefault: boolean
  thinking: Opt[]
  defaultThinking?: string
  contextWindow?: number
}

export interface Provider {
  id: string
  /** Underlying CLI family (`claude` | `codex` | `antigravity` | `gemini` | `grok`), when known. */
  family?: string
  label: string
  /** `ready` | `loading` | `error` | `unavailable` */
  status: string
  enabled: boolean
  error?: string
  models: Model[]
  modes: Opt[]
  defaultMode?: string
}

export function providerOf(v: unknown): Provider | null {
  const id = str(v, 'provider')
  if (!id) return null
  const models = arr(v, 'models')
    .filter((m) => bool(m, 'isSelectable') !== false)
    .map((m): Model | null => {
      const mid = str(m, 'id')
      if (!mid) return null
      return {
        id: mid,
        label: str(m, 'label') || mid,
        description: str(m, 'description') ?? '',
        isDefault: bool(m, 'isDefault') ?? false,
        thinking: opts(m, 'thinkingOptions'),
        defaultThinking: str(m, 'defaultThinkingOptionId'),
        contextWindow: num(m, 'contextWindowMaxTokens'),
      }
    })
    .filter((m): m is Model => !!m)
  return {
    id,
    family: str(v, 'family'),
    label: str(v, 'label') || id.charAt(0).toUpperCase() + id.slice(1),
    status: str(v, 'status') ?? '',
    enabled: bool(v, 'enabled') ?? true,
    error: str(v, 'error'),
    models,
    modes: opts(v, 'modes'),
    defaultMode: str(v, 'defaultModeId'),
  }
}

/** Underlying provider family (`claude` | `codex` | `antigravity` | `gemini` | `grok`), preferring snapshot metadata over id prefix. */
export function providerFamily(provider: string, providers?: readonly Provider[]): string {
  const known = providers?.find((p) => p.id === provider)?.family
  if (known) return known
  const low = provider.toLowerCase()
  for (const f of ['claude', 'codex', 'antigravity', 'gemini', 'grok'])
    if (low === f || low.startsWith(`${f}-`) || low.startsWith(`${f}_`)) return f
  return provider
}

export const providerAvailable = (p: Provider): boolean =>
  p.enabled && p.status !== 'unavailable' && p.status !== 'error'

export const defaultModel = (p: Provider): Model | undefined => p.models.find((m) => m.isDefault) ?? p.models[0]

export interface PermissionAction {
  id: string
  label: string
  allow: boolean
}

export interface Permission {
  id: string
  /** `tool` | `plan` | `question` | `mode` | `other` */
  kind: string
  input?: Json
  detail?: Json
  detailType?: string
  warning?: string
  title: string
  description: string
  actions: PermissionAction[]
}

function summarizeInput(input: Json): string {
  for (const key of [
    'command',
    'CommandLine',
    'command_line',
    'commandLine',
    'file_path',
    'filePath',
    'path',
    'Path',
    'url',
    'Url',
    'query',
    'Query',
    'description',
    'Description',
  ]) {
    const s = str(input, key)
    if (s) return s
  }
  const s = JSON.stringify(input)
  return s.length > 400 ? `${s.slice(0, 400)}…` : s
}

export function permissionOf(v: unknown): Permission | null {
  const id = str(v, 'id')
  if (!id) return null
  const input = obj(v, 'input')
  const detail = obj(v, 'detail')
  return {
    id,
    kind: str(v, 'kind') ?? '',
    input,
    detail,
    detailType: detail ? str(detail, 'type') : undefined,
    warning: str(v, 'warning'),
    title: str(v, 'title') ?? str(v, 'name') ?? 'Permission requested',
    description: str(v, 'description') ?? (input ? summarizeInput(input) : ''),
    actions: arr(v, 'actions')
      .map((a): PermissionAction | null => {
        const aid = str(a, 'id')
        return aid ? { id: aid, label: str(a, 'label') ?? '', allow: str(a, 'behavior') === 'allow' } : null
      })
      .filter((a): a is PermissionAction => !!a),
  }
}

export interface Question {
  /** Optional stable field key (e.g. ACP elicitation property name). */
  id?: string
  /** What the answer is keyed by. */
  header: string
  question: string
  options: { label: string; description: string }[]
  multi: boolean
  /** False when the field may be left empty (optional elicitation field). Defaults to true. */
  required?: boolean
  /** Pre-selected or pre-filled value from schema default. */
  defaultValue?: string | string[]
  /** Whether a free-text "Other" input is offered alongside options. Defaults to true. */
  allowOther?: boolean
}

export function questionsOf(input: Json | undefined): Question[] | null {
  const list = (input as Json | undefined)?.questions
  if (!Array.isArray(list)) return null
  return list.map((q) => {
    const question = str(q, 'question') ?? ''
    const rawDefault = (q as Json | null)?.default
    const defaultValue =
      typeof rawDefault === 'string'
        ? rawDefault
        : Array.isArray(rawDefault)
          ? rawDefault.filter((v): v is string => typeof v === 'string')
          : undefined
    return {
      id: str(q, 'id'),
      header: str(q, 'header') || question,
      question,
      options: arr(q, 'options')
        .map((o) =>
          typeof o === 'string'
            ? { label: o, description: '' }
            : { label: str(o, 'label') ?? '', description: str(o, 'description') ?? '' },
        )
        .filter((o) => o.label),
      multi: bool(q, 'multiSelect') ?? bool(q, 'is_multi_select') ?? false,
      required: bool(q, 'required') ?? true,
      defaultValue,
      allowOther: bool(q, 'allowOther') ?? true,
    }
  })
}

export interface Agent {
  id: string
  workspaceId?: string
  title: string
  provider: string
  cwd: string
  model?: string
  modeId?: string
  thinkingId?: string
  modes: Opt[]
  parentId?: string
  createdAt: string
  updatedAt: string
  contextUsed?: number
  contextMax?: number
  costUsd?: number
  /** `initializing` | `idle` | `running` | `error` | `closed` */
  status: string
  requiresAttention: boolean
  attentionReason?: string
  archived: boolean
  pinned: boolean
  /** Its title was given by someone (Rename; the label `aries.named`), not taken from its first message. */
  named?: boolean
  /** Started by a schedule's run (the label `paseo.schedule-id`). */
  scheduled?: boolean
  pending: Permission[]
  lastUserMessageAt: string
  promptSuggestion?: string
  /** The provider's own session (Claude Code's), when it has one. */
  sessionId?: string
  /** Its switches and choices (fast mode, …). */
  features?: Feature[]
  /** Extra directories the agent may access beyond `cwd` (Antigravity `--add-dir` / ACP `additionalDirectories`). */
  additionalDirectories?: string[]
}

export function agentOf(v: unknown): Agent | null {
  const id = str(v, 'id')
  if (!id) return null
  const cwd = str(v, 'cwd') ?? ''
  const usage = obj(v, 'lastUsage')
  const labels = obj(v, 'labels')
  const title = str(v, 'title')
  const extraDirs = arr(v, 'additionalDirectories').filter((d): d is string => typeof d === 'string' && !!d.trim())
  return {
    id,
    workspaceId: str(v, 'workspaceId'),
    title: title && title.trim() ? title : folderName(cwd),
    provider: str(v, 'provider') ?? '',
    cwd,
    model: str(v, 'model'),
    modeId: str(v, 'currentModeId'),
    thinkingId: str(v, 'thinkingOptionId'),
    modes: opts(v, 'availableModes'),
    parentId: str(v, 'parentAgentId'),
    createdAt: str(v, 'createdAt') ?? '',
    updatedAt: str(v, 'updatedAt') ?? '',
    contextUsed: num(usage, 'contextWindowUsedTokens'),
    contextMax: num(usage, 'contextWindowMaxTokens'),
    costUsd: num(usage, 'totalCostUsd'),
    status: str(v, 'status') ?? 'idle',
    requiresAttention: bool(v, 'requiresAttention') ?? false,
    attentionReason: str(v, 'attentionReason'),
    archived: isSet(v, 'archivedAt'),
    pinned: str(labels, 'aries.pinned') === '1',
    named: str(labels, 'aries.named') === '1',
    scheduled: isSet(labels, 'paseo.schedule-id'),
    pending: arr(v, 'pendingPermissions')
      .map(permissionOf)
      .filter((p): p is Permission => !!p),
    lastUserMessageAt: str(v, 'lastUserMessageAt') ?? '',
    promptSuggestion: str(v, 'promptSuggestion')?.trim() || undefined,
    sessionId: str(obj(v, 'persistence'), 'sessionId'),
    features: featuresOf(v),
    ...(extraDirs.length ? { additionalDirectories: extraDirs } : {}),
  }
}

export const isRunning = (a: Agent): boolean => a.status === 'running' || a.status === 'initializing'

/** The agents list's entries: `{agent: {...}}` or the agent itself. */
export function agentsOf(payload: unknown): Agent[] {
  return arr(payload, 'entries')
    .map((e) => agentOf(obj(e, 'agent') ?? e))
    .filter((a): a is Agent => !!a)
}
