type Json = Record<string, unknown>

export const str = (v: unknown, key: string): string | undefined => {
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
  kind: string
  status: string
  branch?: string
  additions: number
  deletions: number
  activityAt: string
  pinned: boolean
  archiving: boolean
  labels?: string[]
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

export interface Feature {
  id: string
  label: string
  description: string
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
  isMain?: boolean
  thinking: Opt[]
  defaultThinking?: string
  speeds?: Opt[]
  contextWindow?: number
}

export interface ProviderExperimentCapabilities {
  supportsPromptSuggestions?: boolean
  defaultPromptSuggestions?: boolean
  supportsBackgroundCompaction?: boolean
  supportsHabits?: boolean
}

export interface ProviderCapabilities {
  readOnlyMode?: string
  enforcesReadOnly?: boolean
  readOnlyEnforcement?: string
  supportsDenialMessage?: boolean
  modeRanks?: Record<string, number>
  canSteer?: boolean
  canRewindConversation?: boolean
  canRewindFiles?: boolean
  supportsSubagents?: boolean
  supportsMcp?: boolean
  supportsNativeFork?: boolean
  hasReadOnlySandbox?: boolean
  hasNativeToolRestriction?: boolean
  experiments?: ProviderExperimentCapabilities
}

export type AgentRoleWorkspace = 'shared' | 'isolated'
export type AgentRoleContext = 'clean' | 'brief' | 'diff' | 'fork'
export type AgentRoleShortcut = 'review' | 'btw'

export interface AgentRole {
  id: string
  name: string
  provider: string
  icon?: string
  description?: string
  instructions?: string
  model?: string
  modeId?: string
  thinkingOptionId?: string
  workspace?: AgentRoleWorkspace
  context?: AgentRoleContext
  notifyParent?: boolean
  shortcut?: AgentRoleShortcut
}

function roleWorkspaceOf(v: unknown): AgentRoleWorkspace | undefined {
  const s = str(v, 'workspace')
  return s === 'shared' || s === 'isolated' ? s : undefined
}

function roleContextOf(v: unknown): AgentRoleContext | undefined {
  const s = str(v, 'context')
  return s === 'clean' || s === 'brief' || s === 'diff' || s === 'fork' ? s : undefined
}

function roleShortcutOf(v: unknown): AgentRoleShortcut | undefined {
  const s = str(v, 'shortcut')
  return s === 'review' || s === 'btw' ? s : undefined
}

export function agentRolesOf(value: unknown): AgentRole[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry) => {
    const id = str(entry, 'id')
    const name = str(entry, 'name')
    const provider = str(entry, 'provider')
    if (!id || !name || !provider) return []
    const icon = str(entry, 'icon')
    const description = str(entry, 'description')
    const instructions = str(entry, 'instructions')
    const model = str(entry, 'model')
    const modeId = str(entry, 'modeId')
    const thinkingOptionId = str(entry, 'thinkingOptionId')
    const workspace = roleWorkspaceOf(entry)
    const context = roleContextOf(entry)
    const notifyParent = bool(entry, 'notifyParent')
    const shortcut = roleShortcutOf(entry)
    return [
      {
        id,
        name,
        provider,
        ...(icon ? { icon } : {}),
        ...(description ? { description } : {}),
        ...(instructions ? { instructions } : {}),
        ...(model ? { model } : {}),
        ...(modeId ? { modeId } : {}),
        ...(thinkingOptionId ? { thinkingOptionId } : {}),
        ...(workspace ? { workspace } : {}),
        ...(context ? { context } : {}),
        ...(notifyParent !== undefined ? { notifyParent } : {}),
        ...(shortcut ? { shortcut } : {}),
      },
    ]
  })
}

export interface Provider {
  roles?: AgentRole[]
  id: string
  family?: string
  label: string
  status: string
  enabled: boolean
  signedIn?: boolean
  error?: string
  models: Model[]
  modes: Opt[]
  defaultMode?: string
  defaultModel?: string
  defaultThinking?: string
  allowAutoRoute?: boolean
  orchestrationNote?: string
  catalogClientVersion?: string
  capabilities?: ProviderCapabilities
  plan?: ProviderPlan
}

export interface ProviderPlan {
  name: string
  id?: string
  upgradeUri?: string
}

function planOf(v: unknown): ProviderPlan | undefined {
  const p = obj(v, 'plan')
  const name = str(p, 'name')?.trim()
  if (!name) return undefined
  const id = str(p, 'id')
  const upgradeUri = str(p, 'upgradeUri')
  return {
    name,
    ...(id ? { id } : {}),
    ...(upgradeUri?.startsWith('https://') ? { upgradeUri } : {}),
  }
}

function experimentCapabilitiesOf(v: unknown): ProviderExperimentCapabilities | undefined {
  const e = obj(v, 'experiments')
  if (!e) return undefined
  return {
    supportsPromptSuggestions: bool(e, 'supportsPromptSuggestions'),
    defaultPromptSuggestions: bool(e, 'defaultPromptSuggestions'),
    supportsBackgroundCompaction: bool(e, 'supportsBackgroundCompaction'),
    supportsHabits: bool(e, 'supportsHabits'),
  }
}

function capabilitiesOf(v: unknown): ProviderCapabilities | undefined {
  const c = obj(v, 'capabilities')
  if (!c) return undefined
  const experiments = experimentCapabilitiesOf(c)
  return {
    readOnlyMode: str(c, 'readOnlyMode'),
    enforcesReadOnly: bool(c, 'enforcesReadOnly'),
    readOnlyEnforcement: str(c, 'readOnlyEnforcement'),
    supportsDenialMessage: bool(c, 'supportsDenialMessage'),
    modeRanks: obj(c, 'modeRanks')
      ? Object.fromEntries(
          Object.entries(obj(c, 'modeRanks')!).flatMap(([id, rank]) =>
            typeof rank === 'number' ? [[id, rank] as [string, number]] : [],
          ),
        )
      : undefined,
    canSteer: bool(c, 'canSteer'),
    canRewindConversation: bool(c, 'canRewindConversation'),
    canRewindFiles: bool(c, 'canRewindFiles'),
    supportsSubagents: bool(c, 'supportsSubagents'),
    supportsMcp: bool(c, 'supportsMcp'),
    supportsNativeFork: bool(c, 'supportsNativeFork'),
    hasReadOnlySandbox: bool(c, 'hasReadOnlySandbox'),
    hasNativeToolRestriction: bool(c, 'hasNativeToolRestriction'),
    ...(experiments ? { experiments } : {}),
  }
}

export function providerOf(v: unknown): Provider | null {
  const id = str(v, 'provider')
  if (!id) return null
  const models = arr(v, 'models')
    .filter((m) => bool(m, 'isSelectable') !== false)
    .map((m): Model | null => {
      const mid = str(m, 'id')
      if (!mid) return null
      const isMain = bool(m, 'isMain')
      return {
        id: mid,
        label: str(m, 'label') || mid,
        description: str(m, 'description') ?? '',
        isDefault: bool(m, 'isDefault') ?? false,
        ...(isMain !== undefined ? { isMain } : {}),
        thinking: opts(m, 'thinkingOptions'),
        defaultThinking: str(m, 'defaultThinkingOptionId'),
        speeds: opts(m, 'speedOptions'),
        contextWindow: num(m, 'contextWindowMaxTokens'),
      }
    })
    .filter((m): m is Model => !!m)
  const roles = agentRolesOf(arr(v, 'roles'))
  const capabilities = capabilitiesOf(v)
  const defaultModel = str(v, 'defaultModel')
  const defaultThinking = str(v, 'defaultThinking')
  const allowAutoRoute = bool(v, 'allowAutoRoute')
  const orchestrationNote = str(v, 'orchestrationNote')
  const catalogClientVersion = str(v, 'catalogClientVersion')
  const plan = planOf(v)
  return {
    id,
    family: str(v, 'family'),
    label: str(v, 'label') || id.charAt(0).toUpperCase() + id.slice(1),
    status: str(v, 'status') ?? '',
    enabled: bool(v, 'enabled') ?? true,
    signedIn: bool(v, 'signedIn'),
    error: str(v, 'error'),
    models,
    modes: opts(v, 'modes'),
    defaultMode: str(v, 'defaultModeId'),
    ...(defaultModel ? { defaultModel } : {}),
    ...(defaultThinking ? { defaultThinking } : {}),
    ...(allowAutoRoute !== undefined ? { allowAutoRoute } : {}),
    ...(orchestrationNote ? { orchestrationNote } : {}),
    ...(catalogClientVersion ? { catalogClientVersion } : {}),
    ...(roles.length ? { roles } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(plan ? { plan } : {}),
  }
}

export function providerDefaultModel(provider: Provider | undefined): Model | undefined {
  if (!provider?.models.length) return undefined
  if (provider.defaultModel) {
    const exact = provider.models.find((m) => m.id === provider.defaultModel)
    if (exact) return exact
  }
  return provider.models.find((m) => m.isDefault) ?? provider.models[0]
}

export function providerFamily(provider: string, providers?: readonly Provider[]): string {
  const known = providers?.find((p) => p.id === provider)?.family
  if (known) return known
  const low = provider.toLowerCase()
  for (const f of ['claude', 'codex', 'antigravity', 'gemini', 'grok', 'dsh'])
    if (low === f || low.startsWith(`${f}-`) || low.startsWith(`${f}_`)) return f
  return provider
}

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const ALNUM_CHAR_RE = /[\p{L}\p{N}]/u

function badgeWordsOf(raw: string): string[] {
  return raw
    .trim()
    .split(/[\s()[\]{}\-_/|:：·]+/)
    .map((w) =>
      Array.from(w)
        .filter((c) => ALNUM_CHAR_RE.test(c))
        .join(''),
    )
    .filter(Boolean)
}

function firstTwoBadgeOf(raw: string): string {
  const chars = Array.from(raw).filter((c) => ALNUM_CHAR_RE.test(c))
  if (!chars.length) return ''
  if (CJK_CHAR_RE.test(chars[0])) return chars[0]
  return chars.slice(0, 2).join('').toUpperCase()
}

function deriveRawAliasBadge(provider: Pick<Provider, 'id' | 'label'>): string {
  return firstTwoBadgeOf(provider.label || provider.id)
}

function familySiblingsFor(providerId: string, providers?: readonly Provider[]): Provider[] {
  if (!providers || providers.length < 2) return []
  const fam = providerFamily(providerId, providers)
  const enabledSiblings = providers.filter((p) => p.enabled && providerFamily(p.id, providers) === fam)
  if (enabledSiblings.some((p) => p.id === providerId)) {
    return enabledSiblings.length >= 2 ? enabledSiblings : []
  }
  const allSiblings = providers.filter((p) => providerFamily(p.id, providers) === fam)
  return allSiblings.length >= 2 ? allSiblings : []
}

export function providerHasFamilySiblings(providerId: string, providers?: readonly Provider[]): boolean {
  return familySiblingsFor(providerId, providers).length >= 2
}

export function providerAliasBadge(providerId: string, providers?: readonly Provider[]): string | undefined {
  const siblings = familySiblingsFor(providerId, providers)
  if (siblings.length < 2) return undefined
  const fam = providerFamily(providerId, providers)

  const rawById = new Map<string, string>()
  const counts = new Map<string, number>()
  for (const s of siblings) {
    const raw = deriveRawAliasBadge(s)
    rawById.set(s.id, raw)
    counts.set(raw, (counts.get(raw) ?? 0) + 1)
  }

  const mine = rawById.get(providerId)
  if (!mine) return firstTwoBadgeOf(providerId) || undefined
  if ((counts.get(mine) ?? 0) <= 1) return mine

  const used = new Set<string>()
  for (const s of siblings) {
    const raw = rawById.get(s.id) ?? ''
    if ((counts.get(raw) ?? 0) <= 1 && raw) used.add(raw)
  }

  for (let i = 0; i < siblings.length; i++) {
    const s = siblings[i]
    const raw = rawById.get(s.id) ?? ''
    if ((counts.get(raw) ?? 0) <= 1) continue

    const words = badgeWordsOf(s.label || s.id)
    const idWords = badgeWordsOf(s.id).filter((w) => w.toLowerCase() !== fam.toLowerCase())
    const secondWord = words[1] ?? ''
    const secondChars = Array.from(secondWord)
    const firstChars = Array.from(words[0] ?? '')
    const initialsCandidate =
      words.length >= 2 && firstChars.length && secondChars.length
        ? CJK_CHAR_RE.test(secondChars[0])
          ? secondChars[0]
          : `${firstChars[0]}${secondChars[0]}`.toUpperCase()
        : ''
    const suffixTwo = secondChars.length >= 2 ? `${secondChars[0]}${secondChars[1]}`.toUpperCase() : ''
    const idTail = idWords[idWords.length - 1] ?? ''
    const idTailBadge = idTail ? firstTwoBadgeOf(idTail) : ''

    const candidates = [
      s.id.toLowerCase() === fam.toLowerCase() ? raw : '',
      initialsCandidate,
      suffixTwo,
      raw,
      idTailBadge,
      raw ? `${Array.from(raw)[0]}${i + 1}` : `${i + 1}`,
    ].filter(Boolean)

    const chosen = candidates.find((c) => !used.has(c)) ?? `${Array.from(raw || fam || 'P')[0]}${i + 1}`
    used.add(chosen)
    if (s.id === providerId) return chosen
  }
  return mine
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
  kind: string
  input?: Json
  detail?: Json
  detailType?: string
  warning?: string
  title: string
  description: string
  actions: PermissionAction[]
  autoResolveAt?: number
}

export const AUTO_RESOLVE_SHOWN_MS = 60_000

export function autoResolveSecondsLeft(p: Permission, now: number): number | undefined {
  if (p.autoResolveAt === undefined) return undefined
  const left = p.autoResolveAt - now
  if (left > AUTO_RESOLVE_SHOWN_MS) return undefined
  return Math.max(0, Math.ceil(left / 1000))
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
    autoResolveAt: num(v, 'autoResolveAt'),
  }
}

export interface Question {
  id?: string
  header: string
  question: string
  options: { label: string; description: string }[]
  multi: boolean
  required?: boolean
  defaultValue?: string | string[]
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

export interface WorkerDiffStat {
  additions: number
  deletions: number
  files: string[]
}

export interface WorkerArtifact {
  relativePath: string
  sizeBytes: number
  modifiedAt: string
}

export interface BoardItem {
  id: string
  kind: string
  title: string
  summary: string
  path: string
  authorAgentId?: string
  provider?: string
  model?: string
  sizeBytes?: number
  createdAt: string
  updatedAt?: string
}

export interface CollabBoard {
  id: string
  workspaceDir: string
  createdAt: string
  updatedAt?: string
  items: BoardItem[]
}

export function boardItemOf(v: unknown): BoardItem | null {
  const id = str(v, 'id')
  const title = str(v, 'title')
  const path = str(v, 'path')
  if (!id || !title || !path) return null
  return {
    id,
    kind: str(v, 'kind') ?? 'note',
    title,
    summary: str(v, 'summary') ?? '',
    path,
    authorAgentId: str(v, 'authorAgentId'),
    provider: str(v, 'provider'),
    model: str(v, 'model'),
    sizeBytes: num(v, 'sizeBytes'),
    createdAt: str(v, 'createdAt') ?? '',
    updatedAt: str(v, 'updatedAt'),
  }
}

export function boardOf(v: unknown): CollabBoard | null {
  const id = str(v, 'id')
  if (!id) return null
  return {
    id,
    workspaceDir: str(v, 'workspaceDir') ?? '',
    createdAt: str(v, 'createdAt') ?? '',
    updatedAt: str(v, 'updatedAt'),
    items: arr(v, 'items')
      .map(boardItemOf)
      .filter((item): item is BoardItem => !!item),
  }
}

export interface AgentLineage {
  parentAgentId?: string
  rootAgentId?: string
  role?: string
  visibility?: string
  isolation?: string
  managedBy?: string
  userMention?: boolean
  depth?: number
  label?: string
  wakeGroupId?: string
  notifyParent?: boolean
  worktreeDir?: string
  worktreeBranch?: string
  baseSha?: string
  fromDirty?: boolean
  runDir?: string
  workspaceDir?: string
  appliedAt?: string
  appliedPaths?: string[]
  settledAt?: string
  settledReason?: string
  outcome?: string
  interruptedReason?: string
  worktreeRemoved?: boolean
  diffStat?: WorkerDiffStat
  artifacts?: WorkerArtifact[]
  contextMode?: string
  routeReason?: string
}

export interface AgentSegment {
  provider: string
  model?: string
  sessionId?: string
  endedAt?: string
  summary?: string
}

export interface AgentOrchStats {
  totalWorkers: number
  activeWorkers: number
  totalCostUsd?: number
  totalDurationMs?: number
}

export interface AgentExecution {
  version?: number
  intent?: string
  profile?: string
  phase?: string
  attempt?: number
  recoveryAttempts?: number
  recoveryLimit?: number
  reason?: string
  detail?: string
}

export interface WorkerActivityTool {
  name: string
  status: string
  target?: string
}

export interface WorkerActivity {
  toolCallCount?: number
  hasAssistantText?: boolean
  runningTool?: WorkerActivityTool
  lastTool?: WorkerActivityTool
  silentSecs?: number
}

export interface WorkerFailure {
  reason: string
  retryable: boolean
  detail: string
  at?: string
  resetAt?: string
}

export interface AgentWorkerState {
  phase?: string
  interruption?: { code?: string; message?: string }
  deliverable?: {
    kind?: string
    owner?: string
    actionable?: boolean
    settledReason?: string
  }
  capabilities?: { canRetrySamePolicy?: boolean; canChangeModeLive?: boolean }
  activity?: WorkerActivity
  lastFailure?: WorkerFailure
  queuedFollowups?: number
}

export interface HabitSuggestion {
  id: string
  label: string
  prompt: string
}

export interface Agent {
  id: string
  workspaceId?: string
  title: string
  provider: string
  agentOf?: string
  agentHostId?: string
  agentHostProvider?: string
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
  status: string
  requiresAttention: boolean
  attentionReason?: string
  lastError?: string
  archived: boolean
  pinned: boolean
  muted?: boolean
  named?: boolean
  group?: string
  scheduled?: boolean
  pending: Permission[]
  lastUserMessageAt: string
  promptSuggestion?: string
  habitSuggestions?: HabitSuggestion[]
  sessionId?: string
  features?: Feature[]
  additionalDirectories?: string[]
  agentRoleName?: string
  lineage?: AgentLineage
  segments?: AgentSegment[]
  collaborationStopped?: boolean
  consecutiveWorkerFailures?: number
  workerFailureLimit?: number
  pendingInboxCount?: number
  waitingOnWorkers?: number
  continueAt?: string
  orchStats?: AgentOrchStats
  execution?: AgentExecution
  workerState?: AgentWorkerState
  activity?: WorkerActivity
  lastFailure?: WorkerFailure
  queuedFollowups?: number
}

function lineageOf(v: unknown): AgentLineage | undefined {
  const l = obj(v, 'lineage')
  if (!l) return undefined
  const ds = obj(l, 'diffStat')
  const diffStat: WorkerDiffStat | undefined = ds
    ? {
        additions: num(ds, 'additions') ?? 0,
        deletions: num(ds, 'deletions') ?? 0,
        files: arr(ds, 'files').filter((f): f is string => typeof f === 'string'),
      }
    : undefined
  const artifacts: WorkerArtifact[] = arr(l, 'artifacts')
    .map((entry): WorkerArtifact | null => {
      const relativePath = str(entry, 'relativePath')
      if (!relativePath) return null
      return {
        relativePath,
        sizeBytes: num(entry, 'sizeBytes') ?? 0,
        modifiedAt: str(entry, 'modifiedAt') ?? '',
      }
    })
    .filter((a): a is WorkerArtifact => !!a)
  const appliedPaths = arr(l, 'appliedPaths').filter((p): p is string => typeof p === 'string')
  return {
    parentAgentId: str(l, 'parentAgentId'),
    rootAgentId: str(l, 'rootAgentId'),
    role: str(l, 'role'),
    visibility: str(l, 'visibility'),
    isolation: str(l, 'isolation'),
    managedBy: str(l, 'managedBy'),
    userMention: bool(l, 'userMention'),
    depth: num(l, 'depth'),
    label: str(l, 'label'),
    wakeGroupId: str(l, 'wakeGroupId'),
    notifyParent: bool(l, 'notifyParent'),
    worktreeDir: str(l, 'worktreeDir'),
    worktreeBranch: str(l, 'worktreeBranch'),
    baseSha: str(l, 'baseSha'),
    fromDirty: bool(l, 'fromDirty'),
    runDir: str(l, 'runDir'),
    workspaceDir: str(l, 'workspaceDir'),
    appliedAt: str(l, 'appliedAt'),
    ...(appliedPaths.length ? { appliedPaths } : {}),
    settledAt: str(l, 'settledAt'),
    settledReason: str(l, 'settledReason'),
    outcome: str(l, 'outcome'),
    interruptedReason: str(l, 'interruptedReason'),
    worktreeRemoved: bool(l, 'worktreeRemoved'),
    contextMode: str(l, 'contextMode'),
    routeReason: str(l, 'routeReason'),
    ...(diffStat ? { diffStat } : {}),
    ...(artifacts.length ? { artifacts } : {}),
  }
}

function segmentsOf(v: unknown): AgentSegment[] {
  return arr(v, 'segments')
    .map((s): AgentSegment | null => {
      const provider = str(s, 'provider')
      if (!provider) return null
      return {
        provider,
        model: str(s, 'model'),
        sessionId: str(s, 'sessionId'),
        endedAt: str(s, 'endedAt'),
        summary: str(s, 'summary'),
      }
    })
    .filter((s): s is AgentSegment => !!s)
}

function orchStatsOf(v: unknown): AgentOrchStats | undefined {
  const s = obj(v, 'orchStats')
  if (!s) return undefined
  const totalWorkers = num(s, 'totalWorkers')
  const activeWorkers = num(s, 'activeWorkers')
  if (totalWorkers === undefined || activeWorkers === undefined) return undefined
  const totalCostUsd = num(s, 'totalCostUsd')
  const totalDurationMs = num(s, 'totalDurationMs')
  return {
    totalWorkers,
    activeWorkers,
    ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
    ...(totalDurationMs !== undefined ? { totalDurationMs } : {}),
  }
}

function executionOf(v: unknown): AgentExecution | undefined {
  const e = obj(v, 'execution')
  if (!e) return undefined
  const version = num(e, 'version')
  const attempt = num(e, 'attempt')
  const recoveryAttempts = num(e, 'recoveryAttempts')
  const recoveryLimit = num(e, 'recoveryLimit')
  return {
    ...(version !== undefined ? { version } : {}),
    intent: str(e, 'intent'),
    profile: str(e, 'profile'),
    phase: str(e, 'phase'),
    ...(attempt !== undefined ? { attempt } : {}),
    ...(recoveryAttempts !== undefined ? { recoveryAttempts } : {}),
    ...(recoveryLimit !== undefined ? { recoveryLimit } : {}),
    reason: str(e, 'reason'),
    detail: str(e, 'detail'),
  }
}

function workerActivityToolOf(v: unknown, key: string): WorkerActivityTool | undefined {
  const t = obj(v, key)
  if (!t) return undefined
  const name = str(t, 'name')
  const status = str(t, 'status')
  if (!name || !status) return undefined
  const target = str(t, 'target')
  return { name, status, ...(target ? { target } : {}) }
}

function workerActivityOf(v: unknown): WorkerActivity | undefined {
  const a = obj(v, 'activity')
  if (!a) return undefined
  const toolCallCount = num(a, 'toolCallCount')
  const hasAssistantText = bool(a, 'hasAssistantText')
  const runningTool = workerActivityToolOf(a, 'runningTool')
  const lastTool = workerActivityToolOf(a, 'lastTool')
  const silentSecs = num(a, 'silentSecs')
  if (
    toolCallCount === undefined &&
    hasAssistantText === undefined &&
    !runningTool &&
    !lastTool &&
    silentSecs === undefined
  )
    return undefined
  return {
    ...(toolCallCount !== undefined ? { toolCallCount } : {}),
    ...(hasAssistantText !== undefined ? { hasAssistantText } : {}),
    ...(runningTool ? { runningTool } : {}),
    ...(lastTool ? { lastTool } : {}),
    ...(silentSecs !== undefined ? { silentSecs } : {}),
  }
}

function workerFailureOf(v: unknown): WorkerFailure | undefined {
  const f = obj(v, 'lastFailure')
  if (!f) return undefined
  const reason = str(f, 'reason')
  if (!reason) return undefined
  const detail = str(f, 'detail') ?? ''
  const retryable = bool(f, 'retryable') ?? false
  const at = str(f, 'at')
  const resetAt = str(f, 'resetAt')
  return {
    reason,
    retryable,
    detail,
    ...(at ? { at } : {}),
    ...(resetAt ? { resetAt } : {}),
  }
}

function workerStateOf(v: unknown): AgentWorkerState | undefined {
  const w = obj(v, 'workerState')
  if (!w) return undefined
  const interruption = obj(w, 'interruption')
  const deliverable = obj(w, 'deliverable')
  const capabilities = obj(w, 'capabilities')
  const activity = workerActivityOf(w)
  const lastFailure = workerFailureOf(w)
  const queuedFollowups = num(w, 'queuedFollowups')
  return {
    phase: str(w, 'phase'),
    ...(interruption
      ? { interruption: { code: str(interruption, 'code'), message: str(interruption, 'message') } }
      : {}),
    ...(deliverable
      ? {
          deliverable: {
            kind: str(deliverable, 'kind'),
            owner: str(deliverable, 'owner'),
            actionable: bool(deliverable, 'actionable'),
            settledReason: str(deliverable, 'settledReason'),
          },
        }
      : {}),
    ...(capabilities
      ? {
          capabilities: {
            canRetrySamePolicy: bool(capabilities, 'canRetrySamePolicy'),
            canChangeModeLive: bool(capabilities, 'canChangeModeLive'),
          },
        }
      : {}),
    ...(activity ? { activity } : {}),
    ...(lastFailure ? { lastFailure } : {}),
    ...(queuedFollowups ? { queuedFollowups } : {}),
  }
}

export function agentOf(v: unknown): Agent | null {
  const id = str(v, 'id')
  if (!id) return null
  const cwd = str(v, 'cwd') ?? ''
  const usage = obj(v, 'lastUsage')
  const labels = obj(v, 'labels')
  const title = str(v, 'title')
  const extraDirs = arr(v, 'additionalDirectories').filter((d): d is string => typeof d === 'string' && !!d.trim())
  const agentRoleName = str(v, 'agentRoleName')?.trim()
  const agentHost = obj(v, 'agentHost')
  const agentHostName = str(agentHost, 'name')
  const agentHostId = str(agentHost, 'id')
  const agentHostProvider = str(agentHost, 'provider')
  const lineage = lineageOf(v)
  const segments = segmentsOf(v)
  const collaborationStopped = bool(v, 'collaborationStopped')
  const consecutiveWorkerFailures = num(v, 'consecutiveWorkerFailures')
  const rawWorkerFailureLimit = num(v, 'workerFailureLimit')
  const workerFailureLimit =
    rawWorkerFailureLimit !== undefined && Number.isInteger(rawWorkerFailureLimit) && rawWorkerFailureLimit >= 1
      ? rawWorkerFailureLimit
      : undefined
  const pendingInboxCount = num(v, 'pendingInboxCount')
  const waitingOnWorkers = num(v, 'waitingOnWorkers')
  const orchStats = orchStatsOf(v)
  const execution = executionOf(v)
  const workerState = workerStateOf(v)
  const activity = workerActivityOf(v)
  const lastFailure = workerFailureOf(v)
  const queuedFollowups = num(v, 'queuedFollowups')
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
    ...(agentHostName ? { agentOf: agentHostName } : {}),
    ...(agentHostId ? { agentHostId } : {}),
    ...(agentHostProvider ? { agentHostProvider } : {}),
    requiresAttention: bool(v, 'requiresAttention') ?? false,
    attentionReason: str(v, 'attentionReason'),
    ...(str(v, 'lastError') ? { lastError: str(v, 'lastError') } : {}),
    archived: isSet(v, 'archivedAt'),
    pinned: str(labels, 'aries.pinned') === '1',
    ...(str(labels, 'aries.muted') === '1' ? { muted: true } : {}),
    named: str(labels, 'aries.named') === '1',
    ...(str(labels, 'aries.group') ? { group: str(labels, 'aries.group') } : {}),
    scheduled: isSet(labels, 'aries.schedule-id') || isSet(labels, 'paseo.schedule-id'),
    pending: arr(v, 'pendingPermissions')
      .map(permissionOf)
      .filter((p): p is Permission => !!p),
    lastUserMessageAt: str(v, 'lastUserMessageAt') ?? '',
    promptSuggestion: str(v, 'promptSuggestion')?.trim() || undefined,
    ...((): { habitSuggestions?: HabitSuggestion[] } => {
      const list = arr(v, 'habitSuggestions')
        .map((item): HabitSuggestion | null => {
          const id = str(item, 'id')?.trim()
          const label = str(item, 'label')?.trim()
          const prompt = str(item, 'prompt')?.trim()
          return id && label && prompt ? { id, label, prompt } : null
        })
        .filter((x): x is HabitSuggestion => !!x)
      return list.length ? { habitSuggestions: list } : {}
    })(),
    sessionId: str(obj(v, 'persistence'), 'sessionId'),
    features: featuresOf(v),
    ...(extraDirs.length ? { additionalDirectories: extraDirs } : {}),
    ...(agentRoleName ? { agentRoleName } : {}),
    ...(lineage ? { lineage } : {}),
    ...(segments.length ? { segments } : {}),
    ...(collaborationStopped ? { collaborationStopped } : {}),
    ...(consecutiveWorkerFailures ? { consecutiveWorkerFailures } : {}),
    ...(workerFailureLimit !== undefined ? { workerFailureLimit } : {}),
    ...(pendingInboxCount ? { pendingInboxCount } : {}),
    ...(waitingOnWorkers ? { waitingOnWorkers } : {}),
    ...(str(v, 'continueAt') ? { continueAt: str(v, 'continueAt') } : {}),
    ...(orchStats ? { orchStats } : {}),
    ...(execution ? { execution } : {}),
    ...(workerState ? { workerState } : {}),
    ...(activity ? { activity } : {}),
    ...(lastFailure ? { lastFailure } : {}),
    ...(queuedFollowups ? { queuedFollowups } : {}),
  }
}

export const isRunning = (a: Agent): boolean => a.status === 'running' || a.status === 'initializing'

export const isWaitingOnWorkers = (a: Agent): boolean =>
  !a.archived && ((a.waitingOnWorkers ?? 0) > 0 || a.execution?.phase === 'waiting')

export const isBusyOrWaiting = (a: Agent): boolean => isRunning(a) || isWaitingOnWorkers(a)

export type WorkerOutcome = 'running' | 'waiting' | 'interrupted' | 'failed' | 'canceled' | 'completed'

function phaseOutcome(phase: string | undefined): WorkerOutcome | undefined {
  switch (phase) {
    case 'failed':
      return 'failed'
    case 'interrupted':
      return 'interrupted'
    case 'canceled':
      return 'canceled'
    case 'completed':
      return 'completed'
    case 'recovering':
    case 'starting':
    case 'running':
      return 'running'
    case 'waiting':
      return 'waiting'
    default:
      return undefined
  }
}

export function workerOutcome(a: Agent): WorkerOutcome {
  if (a.pending.length > 0) return 'waiting'
  if (isRunning(a)) return 'running'
  const fromPhase = phaseOutcome(a.workerState?.phase) ?? phaseOutcome(a.execution?.phase)
  if (fromPhase) return fromPhase
  if (a.status === 'error' || a.lineage?.outcome === 'failed') return 'failed'
  if (a.lineage?.outcome === 'interrupted' || a.attentionReason === 'interrupted') return 'interrupted'
  if (a.lineage?.outcome === 'canceled') return 'canceled'
  return 'completed'
}

export function workerExecutionReason(a: Agent): string | undefined {
  return (
    a.workerState?.interruption?.message?.trim() ||
    a.workerState?.lastFailure?.detail?.trim() ||
    a.lastFailure?.detail?.trim() ||
    a.execution?.detail?.trim() ||
    a.lineage?.interruptedReason?.trim() ||
    undefined
  )
}

export function isWorkerSettled(a: Agent): boolean {
  const l = a.lineage
  return !!(l?.appliedAt || l?.settledAt || l?.worktreeRemoved)
}

export function hasWorkerWorktreeDiff(a: Agent): boolean {
  const d = a.lineage?.diffStat
  return (d?.files.length ?? 0) > 0 || (d?.additions ?? 0) > 0 || (d?.deletions ?? 0) > 0
}

export function isWorkerActionableForApply(a: Agent): boolean {
  if (a.archived || isRunning(a) || isWorkerSettled(a)) return false
  return a.workerState?.deliverable?.actionable === true
}

export function hasCleanableWorkerWorktree(a: Agent): boolean {
  const l = a.lineage
  if (a.archived || isRunning(a) || !l || l.worktreeRemoved) return false
  const hasDir = !!(l.worktreeDir || l.runDir)
  return hasDir && !!(l.appliedAt || l.settledAt)
}

export const MAX_CONSECUTIVE_WORKER_FAILURES = 3

export function workerFailureLimitOf(a: Pick<Agent, 'workerFailureLimit'>): number {
  const limit = a.workerFailureLimit
  return typeof limit === 'number' && Number.isInteger(limit) && limit >= 1 ? limit : MAX_CONSECUTIVE_WORKER_FAILURES
}

export function isWorkerFailureBreakerTripped(
  a: Pick<Agent, 'consecutiveWorkerFailures' | 'workerFailureLimit'>,
): boolean {
  return (a.consecutiveWorkerFailures ?? 0) >= workerFailureLimitOf(a)
}

export interface WorkerPhaseGroup {
  id: string
  label: string
  wakeGroupId?: string
  workers: Agent[]
  activeCount: number
  waitingCount: number
  doneCount: number
  interruptedCount: number
  failedCount: number
  createdAt: string
  running: boolean
}

const UPPER_TOKENS = new Set(['ui', 'api', 'pr', 'ci', 'db', 'ios', 'rpc', 'mcp', 'ux', 'ts', 'js'])

function humanizeGroupId(raw: string): string {
  const clean = raw
    .replace(/([a-zA-Z]{2,})(\d+)/g, '$1 $2')
    .replace(/[-_]+/g, ' ')
    .trim()
  if (!clean) return raw
  return clean
    .split(/\s+/)
    .map((word) => {
      const lower = word.toLowerCase()
      if (UPPER_TOKENS.has(lower)) return lower.toUpperCase()
      return word.replace(/^([a-z])/, (_, first: string) => first.toUpperCase())
    })
    .join(' ')
}

export function workerUrgencyRank(w: Agent): number {
  const out = workerOutcome(w)
  if (out === 'waiting') return 0
  if (out === 'running') return 1
  if (out === 'failed') return 2
  if (out === 'interrupted') return 3
  if (isWorkerActionableForApply(w)) return 4
  return 5
}

const cmpIsoAsc = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

export function groupWorkersByPhase(workers: readonly Agent[]): WorkerPhaseGroup[] {
  const sorted = [...workers].sort((a, b) => cmpIsoAsc(a.createdAt, b.createdAt))
  const groups: WorkerPhaseGroup[] = []
  const byWakeId = new Map<string, WorkerPhaseGroup>()
  const WAVE_GAP_MS = 90_000

  for (const w of sorted) {
    const gid = w.lineage?.wakeGroupId?.trim() || undefined
    let target: WorkerPhaseGroup | undefined
    if (gid) {
      target = byWakeId.get(gid)
      if (!target) {
        target = {
          id: `g:${gid}`,
          label: humanizeGroupId(gid),
          wakeGroupId: gid,
          workers: [],
          activeCount: 0,
          waitingCount: 0,
          doneCount: 0,
          interruptedCount: 0,
          failedCount: 0,
          createdAt: w.createdAt,
          running: false,
        }
        byWakeId.set(gid, target)
        groups.push(target)
      }
    } else {
      const prev = groups[groups.length - 1]
      const prevTime = prev ? Date.parse(prev.workers[prev.workers.length - 1]?.createdAt || prev.createdAt) : NaN
      const curTime = Date.parse(w.createdAt)
      if (
        prev &&
        !prev.wakeGroupId &&
        Number.isFinite(prevTime) &&
        Number.isFinite(curTime) &&
        Math.abs(curTime - prevTime) <= WAVE_GAP_MS
      ) {
        target = prev
      } else {
        target = {
          id: `w:${w.id}`,
          label: w.lineage?.label || w.title || 'Subtask',
          workers: [],
          activeCount: 0,
          waitingCount: 0,
          doneCount: 0,
          interruptedCount: 0,
          failedCount: 0,
          createdAt: w.createdAt,
          running: false,
        }
        groups.push(target)
      }
    }
    target.workers.push(w)
    const out = workerOutcome(w)
    if (out === 'running') {
      target.activeCount++
      target.running = true
    } else if (out === 'waiting') {
      target.waitingCount++
      target.running = true
    } else if (out === 'interrupted') {
      target.interruptedCount++
    } else if (out === 'failed') {
      target.failedCount++
    } else {
      target.doneCount++
    }
  }
  for (const g of groups) {
    g.workers.sort((a, b) => {
      const ra = workerUrgencyRank(a)
      const rb = workerUrgencyRank(b)
      if (ra !== rb) return ra - rb
      return cmpIsoAsc(a.createdAt, b.createdAt)
    })
  }
  return groups
}

export const isSupervisedWorker = (a: Agent): boolean => !!a.parentId && a.lineage?.visibility !== 'promoted'

export function isMuted(a: Agent, agents: Record<string, Agent>): boolean {
  const seen = new Set<string>()
  for (let at: Agent | undefined = a; at && !seen.has(at.id);) {
    if (at.muted) return true
    seen.add(at.id)
    at = isSupervisedWorker(at) ? agents[at.parentId!] : undefined
  }
  return false
}

const childrenByParentCache = new WeakMap<
  Record<string, Agent>,
  { byParent: Map<string, Agent[]>; results: Map<string, Agent[]> }
>()

function parentChildIndex(agents: Record<string, Agent>) {
  let cached = childrenByParentCache.get(agents)
  if (!cached) {
    const byParent = new Map<string, Agent[]>()
    for (const id in agents) {
      const a = agents[id]
      if (a.archived || a.lineage?.role === 'handoff') continue
      const p1 = a.parentId
      const p2 = a.lineage?.parentAgentId
      if (p1) {
        let list = byParent.get(p1)
        if (!list) {
          list = []
          byParent.set(p1, list)
        }
        list.push(a)
      }
      if (p2 && p2 !== p1) {
        let list = byParent.get(p2)
        if (!list) {
          list = []
          byParent.set(p2, list)
        }
        list.push(a)
      }
    }
    cached = { byParent, results: new Map() }
    childrenByParentCache.set(agents, cached)
  }
  return cached
}

export function supervisedWorkersOf(agents: Record<string, Agent>, parentId: string): Agent[] {
  const index = parentChildIndex(agents)
  const hit = index.results.get(parentId)
  if (hit) return hit
  const out: Agent[] = []
  const visited = new Set<string>([parentId])
  const queue: string[] = [parentId]
  let head = 0
  while (head < queue.length) {
    const cur = queue[head++]
    const kids = index.byParent.get(cur)
    if (!kids) continue
    for (const a of kids) {
      if (visited.has(a.id)) continue
      if (cur !== parentId && !isSupervisedWorker(a)) continue
      visited.add(a.id)
      out.push(a)
      if (isSupervisedWorker(a)) queue.push(a.id)
    }
  }
  if (out.length > 1) out.sort((a, b) => cmpIsoAsc(a.createdAt, b.createdAt))
  index.results.set(parentId, out)
  return out
}

export function bubbledPendingOf(
  agents: Record<string, Agent>,
  agentId: string,
  excludeWorkerId?: string,
): { agent: Agent; permission: Permission; fromWorker: boolean }[] {
  const out: { agent: Agent; permission: Permission; fromWorker: boolean }[] = []
  const self = agents[agentId]
  if (self && !self.archived) {
    for (const permission of self.pending) out.push({ agent: self, permission, fromWorker: false })
  }
  for (const child of supervisedWorkersOf(agents, agentId)) {
    if (!isSupervisedWorker(child)) continue
    if (excludeWorkerId && child.id === excludeWorkerId) continue
    for (const permission of child.pending) out.push({ agent: child, permission, fromWorker: true })
  }
  return out
}

export function providerTrailOf(agent: Agent): { provider: string; model?: string }[] {
  const raw: { provider: string; model?: string }[] = []
  for (const seg of agent.segments ?? []) {
    if (seg.provider) raw.push({ provider: seg.provider, model: seg.model })
  }
  if (agent.provider) raw.push({ provider: agent.provider, model: agent.model })
  const out: { provider: string; model?: string }[] = []
  for (const item of raw) {
    const prev = out[out.length - 1]
    if (prev && prev.provider === item.provider) {
      out[out.length - 1] = item
    } else {
      out.push(item)
    }
  }
  return out
}

export function agentsOf(payload: unknown): Agent[] {
  return arr(payload, 'entries')
    .map((e) => agentOf(obj(e, 'agent') ?? e))
    .filter((a): a is Agent => !!a)
}
