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
  /** `needs_input` | `failed` | `running` | `waiting` (for the usage limit to lift) | `attention` | `done` */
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
  /** The speeds it takes beyond the standard one (Codex's Fast, Ultrafast). */
  speeds?: Opt[]
  contextWindow?: number
}

export interface ProviderCapabilities {
  readOnlyMode?: string
  enforcesReadOnly?: boolean
  /** `sandbox` | `tool_strip` | `host_intercept` */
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
}

export interface Provider {
  id: string
  /** Underlying CLI family (`claude` | `codex` | `antigravity` | `gemini` | `grok`), when known. */
  family?: string
  label: string
  /** `ready` | `loading` | `error` | `unavailable` */
  status: string
  enabled: boolean
  /** Fast local credential check from service snapshot (true when installed and signed in). */
  signedIn?: boolean
  error?: string
  models: Model[]
  modes: Opt[]
  defaultMode?: string
  /** User-chosen default model id for this provider (`config.providers[id].defaultModel`). */
  defaultModel?: string
  /** User-chosen default thinking level id (`config.providers[id].defaultThinking`). */
  defaultThinking?: string
  /** Whether lead agents / Meta-Router may pick this provider automatically (`false` = manual only). */
  allowAutoRoute?: boolean
  /** Optional short specialty/role note surfaced to orchestration target discovery. */
  orchestrationNote?: string
  capabilities?: ProviderCapabilities
  /** The plan its account is on, when its CLI tells it (Antigravity's): its models are the plan's. */
  plan?: ProviderPlan
}

export interface ProviderPlan {
  name: string
  /** Its id (`free-tier`), when told. */
  id?: string
  /** Where to raise it, when it can be raised (an https link). */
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

function capabilitiesOf(v: unknown): ProviderCapabilities | undefined {
  const c = obj(v, 'capabilities')
  if (!c) return undefined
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
      return {
        id: mid,
        label: str(m, 'label') || mid,
        description: str(m, 'description') ?? '',
        isDefault: bool(m, 'isDefault') ?? false,
        thinking: opts(m, 'thinkingOptions'),
        defaultThinking: str(m, 'defaultThinkingOptionId'),
        speeds: opts(m, 'speedOptions'),
        contextWindow: num(m, 'contextWindowMaxTokens'),
      }
    })
    .filter((m): m is Model => !!m)
  const capabilities = capabilitiesOf(v)
  const defaultModel = str(v, 'defaultModel')
  const defaultThinking = str(v, 'defaultThinking')
  const allowAutoRoute = bool(v, 'allowAutoRoute')
  const orchestrationNote = str(v, 'orchestrationNote')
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
    ...(capabilities ? { capabilities } : {}),
    ...(plan ? { plan } : {}),
  }
}

/** Resolves `provider`'s preferred default model (user-configured defaultModel, else CLI default, else first). */
export function providerDefaultModel(provider: Provider | undefined): Model | undefined {
  if (!provider?.models.length) return undefined
  if (provider.defaultModel) {
    const exact = provider.models.find((m) => m.id === provider.defaultModel)
    if (exact) return exact
  }
  return provider.models.find((m) => m.isDefault) ?? provider.models[0]
}

/** Underlying provider family (`claude` | `codex` | `antigravity` | `gemini` | `grok` | `dsh`), preferring snapshot metadata over id prefix. */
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
  // Historical timeline / disabled account fallback: disambiguate against all configured providers in this family.
  const allSiblings = providers.filter((p) => providerFamily(p.id, providers) === fam)
  return allSiblings.length >= 2 ? allSiblings : []
}

/** True when 2+ providers share the same underlying CLI family (e.g. multiple Antigravity or Claude accounts). */
export function providerHasFamilySiblings(providerId: string, providers?: readonly Provider[]): boolean {
  return familySiblingsFor(providerId, providers).length >= 2
}

/**
 * Compact 1–2 char corner badge (`AN`, `BO`, `CL`, `WO`, `公`) shown on a
 * provider's mark across the entire UI ONLY when 2+ providers share the same
 * CLI family/logo. Uses the first 2 uppercase characters of the provider's name
 * (or 1 CJK char), with deterministic collision fallback if siblings share the
 * same prefix (e.g. `"Claude Code"` + `"Claude Work"` -> `CC` / `CW`).
 */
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

  // Deterministic collision resolution only when 2+ siblings share the exact same first 2 letters.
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
      // Prefer keeping the base/default account's plain first-2-letters (`CL`), then word initials (`CW`, `C2`).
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

export const providerSignedIn = (p: Provider): boolean => providerAvailable(p) && p.signedIn === true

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
  /**
   * A question that need not hold the agent up: when (Unix ms) the service
   * lets it go unanswered and the agent goes on with its own recommendation,
   * unless someone starts on an answer first (`snoozePermission`).
   */
  autoResolveAt?: number
}

/** How long a question with `autoResolveAt` goes unremarked before its countdown shows (as Codex's own client). */
export const AUTO_RESOLVE_SHOWN_MS = 60_000

/**
 * The countdown to show on a question that goes on without an answer:
 * seconds left, once in the last minute; `undefined` before that or if it waits.
 */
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
  /** `note` | `file` | `diff` | `verdict` */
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
  /** `worker` | `reviewer` | `side` | `compare` | `handoff` */
  role?: string
  /** `supervised` | `promoted` */
  visibility?: string
  /** `shared-readonly` | `worktree` | `isolated-dir` | `shared-rw` */
  isolation?: string
  /** Who owns consuming this worker's deliverables: `'agent'` (orchestrated scaffolding) | `'user'` (explicit UI launch). */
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
  /** Set when worktree/artifacts were objectively settled (`applied` | `merged` | `empty` | `cleaned` | `removed`). */
  settledAt?: string
  settledReason?: string
  /** Honest terminal outcome: `'completed'` | `'interrupted'` | `'failed'` | `'canceled'`. */
  outcome?: string
  interruptedReason?: string
  worktreeRemoved?: boolean
  diffStat?: WorkerDiffStat
  artifacts?: WorkerArtifact[]
  /** How parent context was inherited for side chats: `'fork'` (native) | `'brief'` (portable). */
  contextMode?: string
  /** Concise human-readable Meta-Router explanation when auto-routed or resolved via fallback. */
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

/** Provider-neutral lifecycle contract emitted by the service for supervised work. */
export interface AgentExecution {
  version?: number
  /** `conversation` | `review` | `consult` | `research` | `implement` | `handoff` */
  intent?: string
  /** `interactive` | `read_only` | `isolated_write` | `shared_write` */
  profile?: string
  /** `idle` | `planned` | `starting` | `running` | `waiting` | `recovering` | terminal */
  phase?: string
  attempt?: number
  recoveryAttempts?: number
  recoveryLimit?: number
  reason?: string
  detail?: string
}

/** Backend-owned worker projection. Clients consume it before legacy lineage fallbacks. */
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
  /** What its last turn failed of, in a line (its timeline has the whole); gone once a turn ends otherwise. */
  lastError?: string
  archived: boolean
  pinned: boolean
  /** Its notifications are off but for a question, an approval or a failure (the label `aries.muted`). */
  muted?: boolean
  /** Its title was given by someone (Rename; the label `aries.named`), not taken from its first message. */
  named?: boolean
  /** The sidebar group of the user's it is in (the label `aries.group`). */
  group?: string
  /** Started by a schedule's run (the label `paseo.schedule-id`). */
  scheduled?: boolean
  pending: Permission[]
  lastUserMessageAt: string
  promptSuggestion?: string
  habitSuggestions?: HabitSuggestion[]
  /** The provider's own session (Claude Code's), when it has one. */
  sessionId?: string
  /** Its switches and choices (fast mode, …). */
  features?: Feature[]
  /** Extra directories the agent may access beyond `cwd` (Antigravity `--add-dir` / ACP `additionalDirectories`). */
  additionalDirectories?: string[]
  /** Orchestration provenance & worker metadata, when part of a multi-agent tree. */
  lineage?: AgentLineage
  /** Previous provider segments from seamless in-place handoffs. */
  segments?: AgentSegment[]
  /** Set when the user stops a parent agent, halting automatic delegation/wakeups until resumed. */
  collaborationStopped?: boolean
  /** Consecutive failed delegated workers since last success or human message. */
  consecutiveWorkerFailures?: number
  /** Number of settled worker deliveries currently queued in this parent's inbox. */
  pendingInboxCount?: number
  /** Number of active (running/settling) notifying child workers this parent is waiting on. */
  waitingOnWorkers?: number
  /** Stopped by its plan's usage limit: when it goes on by itself (ISO), the limit lifted. */
  continueAt?: string
  /** Rolled-up orchestration tree stats when this conversation has supervised workers. */
  orchStats?: AgentOrchStats
  /** Canonical execution state. Legacy lineage outcome fields remain as a compatibility projection. */
  execution?: AgentExecution
  /** Canonical supervised-worker view. Absent on older service snapshots. */
  workerState?: AgentWorkerState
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

function workerStateOf(v: unknown): AgentWorkerState | undefined {
  const w = obj(v, 'workerState')
  if (!w) return undefined
  const interruption = obj(w, 'interruption')
  const deliverable = obj(w, 'deliverable')
  const capabilities = obj(w, 'capabilities')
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
  const lineage = lineageOf(v)
  const segments = segmentsOf(v)
  const collaborationStopped = bool(v, 'collaborationStopped')
  const consecutiveWorkerFailures = num(v, 'consecutiveWorkerFailures')
  const pendingInboxCount = num(v, 'pendingInboxCount')
  const waitingOnWorkers = num(v, 'waitingOnWorkers')
  const orchStats = orchStatsOf(v)
  const execution = executionOf(v)
  const workerState = workerStateOf(v)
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
    ...(lineage ? { lineage } : {}),
    ...(segments.length ? { segments } : {}),
    ...(collaborationStopped ? { collaborationStopped } : {}),
    ...(consecutiveWorkerFailures ? { consecutiveWorkerFailures } : {}),
    ...(pendingInboxCount ? { pendingInboxCount } : {}),
    ...(waitingOnWorkers ? { waitingOnWorkers } : {}),
    ...(str(v, 'continueAt') ? { continueAt: str(v, 'continueAt') } : {}),
    ...(orchStats ? { orchStats } : {}),
    ...(execution ? { execution } : {}),
    ...(workerState ? { workerState } : {}),
  }
}

export const isRunning = (a: Agent): boolean => a.status === 'running' || a.status === 'initializing'

export type WorkerOutcome = 'running' | 'waiting' | 'interrupted' | 'failed' | 'canceled' | 'completed'

/** Honest lifecycle outcome for a supervised worker, separating policy/empty-reply interruptions from clean completions. */
export function workerOutcome(a: Agent): WorkerOutcome {
  if (a.pending.length > 0) return 'waiting'
  if (isRunning(a)) return 'running'
  switch (a.workerState?.phase) {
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
      break
  }
  switch (a.execution?.phase) {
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
      break
  }
  if (a.status === 'error' || a.lineage?.outcome === 'failed') return 'failed'
  if (a.lineage?.outcome === 'interrupted' || a.attentionReason === 'interrupted') return 'interrupted'
  if (a.lineage?.outcome === 'canceled') return 'canceled'
  return 'completed'
}

/** Canonical human-readable reason for an interrupted execution, with legacy fallback. */
export function workerExecutionReason(a: Agent): string | undefined {
  return (
    a.workerState?.interruption?.message?.trim() ||
    a.execution?.detail?.trim() ||
    a.lineage?.interruptedReason?.trim() ||
    undefined
  )
}

/** True when a worker's isolated output has already been applied, merged, emptied, or removed. */
export function isWorkerSettled(a: Agent): boolean {
  const l = a.lineage
  return !!(l?.appliedAt || l?.settledAt || l?.worktreeRemoved)
}

/** True when a worktree worker has a non-empty recorded diffStat. */
export function hasWorkerWorktreeDiff(a: Agent): boolean {
  const d = a.lineage?.diffStat
  return (d?.files.length ?? 0) > 0 || (d?.additions ?? 0) > 0 || (d?.deletions ?? 0) > 0
}

/**
 * Single source of truth for whether a worker should surface a human-facing "Apply / Copy"
 * affordance or "Ready to apply" attention indicator:
 * - Never while running, archived, or already settled (`appliedAt` / `settledAt` / `worktreeRemoved`).
 * - Agent-managed worktrees (`managedBy === 'agent'`) belong to the orchestrating lead agent and
 *   escalate if the parent stops/errors or finishes a user mention with unconsumed changes.
 */
export function isWorkerActionableForApply(a: Agent, parent?: Agent): boolean {
  if (a.archived || isRunning(a) || isWorkerSettled(a)) return false
  if (a.workerState?.deliverable) return a.workerState.deliverable.actionable === true
  const l = a.lineage
  if (!l) return false
  const hasOutput =
    (l.isolation === 'worktree' && hasWorkerWorktreeDiff(a)) ||
    (l.isolation === 'isolated-dir' && (l.artifacts?.length ?? 0) > 0)
  if (!hasOutput) return false
  if (l.managedBy === 'agent') {
    // One the usage limit stopped is not stranded: it goes on by itself (`continueAt`).
    const parentStranded = !!parent?.collaborationStopped || (parent?.status === 'error' && !parent.continueAt)
    if (!l.userMention || parentStranded) return parentStranded
    return (
      !parent ||
      parent.archived ||
      !l.notifyParent ||
      (parent.consecutiveWorkerFailures ?? 0) >= MAX_CONSECUTIVE_WORKER_FAILURES ||
      (!isRunning(parent) && !parent.pendingInboxCount && !parent.waitingOnWorkers)
    )
  }
  return true
}

/** True when an idle settled worker still has an on-disk worktree or runDir that can be reclaimed. */
export function hasCleanableWorkerWorktree(a: Agent): boolean {
  const l = a.lineage
  if (a.archived || isRunning(a) || !l || l.worktreeRemoved) return false
  const hasDir = !!(l.worktreeDir || l.runDir)
  return hasDir && !!(l.appliedAt || l.settledAt)
}

export const MAX_CONSECUTIVE_WORKER_FAILURES = 3

export interface WorkerPhaseGroup {
  id: string
  /** Display label for this wave/phase (humanized from `wakeGroupId` when present). */
  label: string
  /** Raw `wakeGroupId` when workers belong to an explicit wake group. */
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

/** Lower number = higher attention urgency inside a phase list (anomalies & active work always surface first). */
export function workerUrgencyRank(w: Agent, parent?: Agent): number {
  const out = workerOutcome(w)
  if (out === 'waiting') return 0
  if (out === 'running') return 1
  if (out === 'failed') return 2
  if (out === 'interrupted') return 3
  if (isWorkerActionableForApply(w, parent)) return 4
  return 5
}

/**
 * Groups supervised workers into chronological waves/phases:
 * - Workers sharing a `wakeGroupId` stay together as one phase.
 * - Adjacent ungrouped workers created within 90s share a wave; standalone older workers
 *   keep their own compact phase so multi-PR sessions stay structured instead of flat.
 * - Within each phase, urgent/active/interrupted/actionable workers sort ahead of calm
 *   settled history so problems are never truncated out of view.
 */
export function groupWorkersByPhase(workers: readonly Agent[], parent?: Agent): WorkerPhaseGroup[] {
  const sorted = [...workers].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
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
      const ra = workerUrgencyRank(a, parent)
      const rb = workerUrgencyRank(b, parent)
      if (ra !== rb) return ra - rb
      return a.createdAt.localeCompare(b.createdAt)
    })
  }
  return groups
}

/** True when `a` is a supervised child worker rolled up under its parent instead of cluttering the sidebar. */
export const isSupervisedWorker = (a: Agent): boolean => !!a.parentId && a.lineage?.visibility !== 'promoted'

/** Whether `a` is muted, or the conversation it is a supervised worker of (as the service's `push::muted`). */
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

/**
 * Active (non-archived) supervised worker subtree under `parentId`, oldest first.
 * Traverses recursively through nested supervised workers (`root -> worker -> grandchild`)
 * with cycle protection while stopping recursion at promoted standalone conversations.
 */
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
      // Only include promoted children directly attached to the queried `parentId`;
      // never descend into promoted standalone threads' subtrees.
      if (cur !== parentId && !isSupervisedWorker(a)) continue
      visited.add(a.id)
      out.push(a)
      if (isSupervisedWorker(a)) queue.push(a.id)
    }
  }
  if (out.length > 1) out.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  index.results.set(parentId, out)
  return out
}

/**
 * Pending permissions for `agentId` plus any bubbled up recursively from its supervised
 * worker subtree (`root -> worker -> grandchild`).
 * Pass `excludeWorkerId` when that worker is already visibly docked beside the main thread
 * so the same permission card is never rendered twice side-by-side.
 */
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

/**
 * Chronological provider trail for an agent (historical in-place handoff segments
 * followed by its active provider), collapsing consecutive duplicate providers so
 * stacked badges stay crisp and readable.
 */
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

/** The agents list's entries: `{agent: {...}}` or the agent itself. */
export function agentsOf(payload: unknown): Agent[] {
  return arr(payload, 'entries')
    .map((e) => agentOf(obj(e, 'agent') ?? e))
    .filter((a): a is Agent => !!a)
}
