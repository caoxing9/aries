import { type DiffFile, diffFileOf, errorOf } from './diffView'
import { t, tf } from './i18n'
import { type DirectModelTarget, type MentionInput, mentionModeId, sendDirectMentions } from './mentions'
import {
  type Agent,
  agentOf,
  type AgentRole,
  type BoardItem,
  boardItemOf,
  boardOf,
  type Provider,
  providerAvailable,
  providerDefaultModel,
  providerFamily,
  type WorkerArtifact,
} from './model'
import type { Session } from './session'

type Json = Record<string, unknown>

export type HandoffMode = 'in_place' | 'new_conversation'

export type RouteStrategy = 'different_provider' | 'different_family' | 'any'

export interface RouteSpec {
  strategy?: RouteStrategy
  preferQuota?: boolean
  requireCapabilities?: string[]
  excludeProviders?: string[]
  fallback?: string[]
}

export interface RouteCandidatePreview {
  provider: string
  family?: string
  label: string
  model?: string
  signedIn: boolean
  remainingQuotaPct?: number
  eligible: boolean
  excludedReason?: string
}

export interface RoutePreview {
  provider: string
  family?: string
  label: string
  model?: string
  reason: string
  usedFallback: boolean
  candidates: RouteCandidatePreview[]
}

export type ContextMode = 'clean' | 'brief' | 'attach' | 'diff' | 'fork'

export type RoleShortcut = 'review' | 'btw'

export type RoleWorkspace = 'shared' | 'isolated'

export type RoleContext = 'clean' | 'brief' | 'diff' | 'fork'

export type ConfiguredAgentRole = AgentRole & {
  shortcut?: RoleShortcut
  workspace?: RoleWorkspace
  context?: RoleContext
  notifyParent?: boolean
}

export type ShortcutRoleResolution =
  | { status: 'ready'; role: ConfiguredAgentRole; provider: Provider }
  | { status: 'unavailable'; role: ConfiguredAgentRole; provider: Provider }
  | { status: 'missing' }

export interface RolePermissionInfo {
  modeId?: string
  modeLabel: string
  isReadOnly: boolean
  workspace: RoleWorkspace
}

export const ORCHESTRATION_LIMITS = {
  maxDepth: { path: '/orchestration/maxDepth', defaultValue: 4, min: 1, max: 255 },
  maxWorkersPerGroup: { path: '/orchestration/maxWorkersPerGroup', defaultValue: 4, min: 1, max: 2_147_483_647 },
  maxConsecutiveFailures: {
    path: '/orchestration/maxConsecutiveFailures',
    defaultValue: 3,
    min: 1,
    max: 2_147_483_647,
  },
} as const

export type OrchestrationLimitKey = keyof typeof ORCHESTRATION_LIMITS

export interface DelegateRoleState {
  workspaceKind: 'readonly' | 'shared-writable' | 'isolated'
  isolation: 'isolated' | 'readonly'
  contextMode: ContextMode
  notifyParent: boolean
  roleForcesReadonly: boolean
  contextLockedByRole: boolean
  notifyLockedByRole: boolean
  rolePerm?: RolePermissionInfo
}

export type ContextAttachment =
  | { kind: 'message'; text: string; label?: string }
  | { kind: 'file'; path: string }
  | { kind: 'board'; itemId: string }

export interface WorkerContextSpec {
  mode: ContextMode
  attachments?: ContextAttachment[]
  includeDiff?: boolean
}

export interface DelegateTargetChoice {
  agentRoleId?: string
  role?: ConfiguredAgentRole
  provider: string
  model?: string
  modeId?: string
}

export type DelegateSpawnEntry = {
  agentRoleId?: string
  parentAgentId: string
  to?: string
  route?: RouteSpec
  isolation: 'isolated' | 'shared-readonly' | 'shared'
  modeId?: string
  wakeGroupId?: string
  notifyParent: boolean
  label: string
  prompt: string
  context?: WorkerContextSpec
}

export interface SpawnDelegatedWorkersOptions {
  prompt: string
  label?: string
  isolation: 'isolated' | 'readonly'
  notifyParent: boolean
  context?: WorkerContextSpec
  targets?: readonly DelegateTargetChoice[]
  route?: RouteSpec
  openView?: boolean
}

export interface PlanDelegateSpawnsOptions extends Omit<SpawnDelegatedWorkersOptions, 'openView'> {
  parent: Agent
  providers?: readonly Provider[]
  groupIdSeed?: string
}

export interface MentionDispatchResult {
  created: Agent[]
  failedTargets: DirectModelTarget[]
}

export interface WorkerDiffPayload {
  workerId: string
  fromDirty: boolean
  files: DiffFile[]
  truncated: boolean
  totalFiles: number
  additions: number
  deletions: number
  error?: string
}

export interface WorkerArtifactPreview {
  relativePath: string
  absolutePath: string
  content: string
  truncated: boolean
  isBinary: boolean
  sizeBytes: number
}

export interface WorkerArtifactsPayload {
  workerId: string
  runDir: string
  workspaceDir: string
  artifacts: WorkerArtifact[]
  file?: WorkerArtifactPreview
}

export interface UpdateBoardItemPatch {
  content: string
  title?: string
  summary?: string
  expectedUpdatedAt?: string
}

export interface BoardItemReadPayload {
  boardId: string
  item: BoardItem
  absolutePath: string
  content: string
  truncated: boolean
  isBinary: boolean
  sizeBytes: number
}

export interface ApplyWorkerChangesOptions {
  removeWorktree?: boolean
  paths?: string[]
  overwrite?: boolean
}

export interface ApplyWorkerChangesResult {
  ok: boolean
  error?: string
}

export interface ReconcileWorkersOptions {
  workerId?: string
  timeoutMs?: number
}

export interface ExecuteHandoffOptions {
  agentId: string
  provider: string
  agentHost?: string | null
  agentHostName?: string
  model?: string
  thinkingOptionId?: string
  modeId?: string
  mode: HandoffMode
  brief: string
  initialPrompt?: string
}

export interface OrchestrationDeps {
  getSession(): Session | null
  notify(message: string, tone?: 'info' | 'error'): void
  defaultMentionMode?(provider: Provider): string | undefined
  isShortcutProviderReady?(provider: Provider): boolean
  onShortcutRoleUnavailable?(shortcut: RoleShortcut, status: Exclude<ShortcutRoleResolution, { status: 'ready' }>): void
  onWorkerApplied?(worker: Agent, parent?: Agent): void
  onWorkerOpened?(parentId: string, workerId: string): void
  onWorkerCleanedUp?(workerId: string): void
  onBoardItemUpdated?(boardId: string, item: BoardItem): void
  onBoardItemDeleted?(boardId: string, itemId: string): void
  onBoardCleared?(boardId: string): void
}

export type OrchestrationActions = ReturnType<typeof createOrchestrationActions>

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  const msg = (error as { message?: unknown } | null)?.message
  return typeof msg === 'string' ? msg : String(error)
}

function providerLabel(providers: readonly Provider[], providerId: string): string {
  return providers.find((p) => p.id === providerId)?.label ?? providerId
}

export function defaultOtherProvider(
  currentProvider: string,
  providers: readonly Provider[],
): { provider: string; model?: string } | null {
  const ready = providers.filter(providerAvailable)
  const routable = ready.filter((p) => p.allowAutoRoute !== false)
  const pool = routable.length > 0 ? routable : ready
  const picked =
    pool.find((p) => p.id !== currentProvider && p.signedIn) ??
    pool.find((p) => p.id !== currentProvider) ??
    pool.find((p) => p.signedIn) ??
    pool[0]
  if (!picked) return null
  return { provider: picked.id, model: providerDefaultModel(picked)?.id }
}

export function modeRank(family: string, modeId?: string, provider?: Provider): number {
  if (!modeId) return 1
  const declared = provider?.capabilities?.modeRanks?.[modeId]
  if (declared !== undefined) return declared
  if (provider?.capabilities?.readOnlyMode === modeId) return 0
  if (family === 'codex' || family === 'dsh') {
    if (modeId === 'read-only' || modeId === 'plan') return 0
    if (modeId === 'auto') return 2
    if (modeId === 'auto-review') return 3
    if (modeId === 'full-access') return 4
    return 1
  }
  if (modeId === 'plan') return 0
  if (modeId === 'default') return 1
  if (modeId === 'acceptEdits' || modeId === 'autoEdit') return 2
  if (modeId === 'auto') return 3
  if (modeId === 'bypassPermissions' || modeId === 'yolo' || modeId === 'full-access') return 4
  return 1
}

export function modeForRank(provider: Provider | undefined, maxRank: number): string | undefined {
  if (!provider?.modes.length) return undefined
  const fam = providerFamily(provider.id, [provider])
  let best: { rank: number; id: string } | undefined
  for (const m of provider.modes) {
    const rank = modeRank(fam, m.id, provider)
    if (rank <= maxRank && (!best || rank > best.rank)) best = { rank, id: m.id }
  }
  return best?.id ?? provider.defaultMode ?? provider.modes[0]?.id
}

export function defaultHandoffMode(
  source: Agent,
  target: Provider | undefined,
  handoffMode: HandoffMode,
  providers: readonly Provider[],
  maxRank = 4,
): string | undefined {
  if (!target?.modes.length) return undefined
  const sourceFam = providerFamily(source.provider, providers)
  const sourceProvider = providers.find((p) => p.id === source.provider)
  const sourceRank = Math.min(modeRank(sourceFam, source.modeId, sourceProvider), maxRank)
  if (sourceRank >= 2) return modeForRank(target, sourceRank)
  if (sourceRank === 0 && handoffMode === 'in_place') {
    const ro = target.capabilities?.readOnlyMode
    if (ro && target.modes.some((m) => m.id === ro)) return ro
    return modeForRank(target, 0)
  }
  const fallback = target.defaultMode ?? target.modes[0]?.id
  if (maxRank < 4 && fallback && modeRank(providerFamily(target.id, [target]), fallback, target) > maxRank) {
    return modeForRank(target, maxRank)
  }
  return fallback
}

export function parseRoutePreview(payload: Record<string, unknown>): RoutePreview | null {
  const provider = typeof payload.provider === 'string' ? payload.provider : ''
  if (!provider) return null
  const rawCandidates = Array.isArray(payload.candidates) ? payload.candidates : []
  const candidates: RouteCandidatePreview[] = rawCandidates
    .map((entry): RouteCandidatePreview | null => {
      if (!entry || typeof entry !== 'object') return null
      const c = entry as Json
      const p = typeof c.provider === 'string' ? c.provider : ''
      if (!p) return null
      return {
        provider: p,
        family: typeof c.family === 'string' ? c.family : undefined,
        label: typeof c.label === 'string' && c.label ? c.label : p,
        model: typeof c.model === 'string' ? c.model : undefined,
        signedIn: c.signedIn === true,
        remainingQuotaPct: typeof c.remainingQuotaPct === 'number' ? c.remainingQuotaPct : undefined,
        eligible: c.eligible === true,
        excludedReason: typeof c.excludedReason === 'string' ? c.excludedReason : undefined,
      }
    })
    .filter((c): c is RouteCandidatePreview => !!c)
  return {
    provider,
    family: typeof payload.family === 'string' ? payload.family : undefined,
    label: typeof payload.label === 'string' && payload.label ? payload.label : provider,
    model: typeof payload.model === 'string' ? payload.model : undefined,
    reason: typeof payload.reason === 'string' ? payload.reason : '',
    usedFallback: payload.usedFallback === true,
    candidates,
  }
}

export function resolveOrchestrationLimit(raw: unknown, key: OrchestrationLimitKey): number {
  const { defaultValue, min, max } = ORCHESTRATION_LIMITS[key]
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= min && raw <= max ? raw : defaultValue
}

export function parseOrchestrationLimitInput(raw: string, key: OrchestrationLimitKey): number | null {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  const { min, max } = ORCHESTRATION_LIMITS[key]
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : null
}

export function findRoleById(
  providers: readonly Provider[] | undefined,
  roleId: string,
): { role: ConfiguredAgentRole; provider: Provider } | undefined {
  if (!providers || !roleId) return undefined
  for (const provider of providers) {
    const roles = provider.roles as readonly ConfiguredAgentRole[] | undefined
    const role = roles?.find((entry) => entry.id === roleId)
    if (role) return { role, provider }
  }
  return undefined
}

export function findShortcutRole(
  providers: readonly Provider[],
  shortcut: RoleShortcut,
  isProviderReady: (provider: Provider) => boolean = providerAvailable,
): ShortcutRoleResolution {
  for (const provider of providers) {
    const roles = provider.roles as readonly ConfiguredAgentRole[] | undefined
    const role = roles?.find((entry) => entry.shortcut === shortcut)
    if (!role) continue
    return isProviderReady(provider) ? { status: 'ready', role, provider } : { status: 'unavailable', role, provider }
  }
  return { status: 'missing' }
}

export function describeRolePermissions(role: ConfiguredAgentRole, provider?: Provider): RolePermissionInfo {
  const modeId = role.modeId || provider?.defaultMode || provider?.modes[0]?.id
  const matchedMode = modeId ? provider?.modes.find((m) => m.id === modeId) : undefined
  const modeLabel = matchedMode?.label || modeId || 'Provider default'
  const fam = provider ? providerFamily(provider.id, [provider]) : providerFamily(role.provider)
  const readOnlyMode = provider?.capabilities?.readOnlyMode
  const isReadOnly =
    (!!modeId && !!readOnlyMode && modeId === readOnlyMode) || (!!modeId && modeRank(fam, modeId, provider) === 0)
  const workspace: RoleWorkspace = role.workspace ?? (isReadOnly ? 'shared' : 'isolated')
  return { modeId, modeLabel, isReadOnly, workspace }
}

export function shortcutRoleUnavailableMessage(
  shortcut: RoleShortcut,
  status: Exclude<ShortcutRoleResolution, { status: 'ready' }>,
): string {
  if (shortcut === 'review') {
    return status.status === 'unavailable'
      ? tf(
          'The role assigned to Review changes (@{}) uses an unavailable provider. Reassign it in Settings → Roles.',
          status.role.name,
        )
      : t('No role is assigned to Review changes. Assign one in Settings → Roles.')
  }
  return status.status === 'unavailable'
    ? tf(
        'The role assigned to /btw (@{}) uses an unavailable provider. Reassign it in Settings → Roles.',
        status.role.name,
      )
    : t('No role is assigned to /btw. Assign one in Settings → Roles.')
}

export function buildShortcutReviewPrompt(focus?: string, paths?: readonly string[]): string {
  const scopeNote =
    paths && paths.length > 0
      ? `Focus files:\n${paths
          .slice(0, 30)
          .map((p) => `- ${p}`)
          .join('\n')}`
      : ''
  const focusNote = focus?.trim() ? `Extra focus: ${focus.trim()}` : ''
  return ['Review the current changes.', scopeNote, focusNote].filter(Boolean).join('\n\n')
}

export function resolveDelegateRoleState(opts: {
  role?: ConfiguredAgentRole
  provider?: Provider
  userIsolation: 'isolated' | 'readonly'
  userContextMode: ContextMode
  userNotifyParent: boolean
  hasGitChanges: boolean
}): DelegateRoleState {
  const rolePerm = opts.role ? describeRolePermissions(opts.role, opts.provider) : undefined
  const roleForcesReadonly = opts.role?.workspace === 'shared' && rolePerm?.isReadOnly === true
  const isolation: 'isolated' | 'readonly' = roleForcesReadonly ? 'readonly' : opts.userIsolation
  const workspaceKind: DelegateRoleState['workspaceKind'] =
    isolation === 'readonly' ? 'readonly' : opts.role?.workspace === 'shared' ? 'shared-writable' : 'isolated'
  const contextLockedByRole = !!opts.role?.context
  const contextMode: ContextMode = opts.role?.context
    ? opts.role.context
    : opts.userContextMode === 'diff' && !opts.hasGitChanges
      ? 'clean'
      : opts.userContextMode
  const notifyLockedByRole = opts.role?.notifyParent !== undefined
  const notifyParent = notifyLockedByRole ? opts.role!.notifyParent! : opts.userNotifyParent
  return {
    workspaceKind,
    isolation,
    contextMode,
    notifyParent,
    roleForcesReadonly,
    contextLockedByRole,
    notifyLockedByRole,
    ...(rolePerm ? { rolePerm } : {}),
  }
}

export function planDelegateSpawns(opts: PlanDelegateSpawnsOptions): DelegateSpawnEntry[] {
  const trimmed = opts.prompt.trim()
  if (!trimmed) return []
  const isolation = opts.isolation === 'readonly' ? 'shared-readonly' : 'isolated'
  const attachments =
    opts.context?.attachments && opts.context.attachments.length > 0 ? opts.context.attachments : undefined
  const contextPayload: WorkerContextSpec | undefined = opts.context
    ? {
        mode: opts.context.mode,
        ...(attachments ? { attachments } : {}),
        ...(opts.context.includeDiff ? { includeDiff: true } : {}),
      }
    : undefined

  if (opts.route) {
    return [
      {
        parentAgentId: opts.parent.id,
        route: opts.route,
        isolation,
        notifyParent: opts.notifyParent,
        label: opts.label?.trim() || trimmed.slice(0, 42),
        prompt: trimmed,
        ...(contextPayload ? { context: contextPayload } : {}),
      },
    ]
  }

  const targets = opts.targets ?? []
  if (targets.length === 0) return []
  const multi = targets.length > 1
  const wakeGroupId = multi ? `grp-${opts.groupIdSeed || Date.now().toString(36)}` : undefined
  const baseLabel = opts.label?.trim()
  const labelFor = (providerId: string) => {
    const pLabel = opts.providers ? providerLabel(opts.providers, providerId) : providerId
    if (!multi) return baseLabel || trimmed.slice(0, 42)
    return baseLabel ? `${baseLabel} · ${pLabel}` : `${pLabel} · ${trimmed.slice(0, 28)}`
  }

  return targets.map((target) => {
    const role =
      target.role ?? (target.agentRoleId ? findRoleById(opts.providers, target.agentRoleId)?.role : undefined)
    const agentRoleId = target.agentRoleId ?? role?.id
    const entryIsolation: 'isolated' | 'shared-readonly' | 'shared' =
      opts.isolation === 'readonly' ? 'shared-readonly' : role?.workspace === 'shared' ? 'shared' : 'isolated'
    const entryContext: WorkerContextSpec | undefined = role?.context
      ? {
          mode: role.context,
          ...(attachments ? { attachments } : {}),
        }
      : contextPayload
    const entryNotifyParent = role?.notifyParent !== undefined ? role.notifyParent : opts.notifyParent
    return {
      parentAgentId: opts.parent.id,
      ...(agentRoleId ? { agentRoleId } : {}),
      to: !agentRoleId && target.model ? `${target.provider}:${target.model}` : target.provider,
      isolation: entryIsolation,
      ...(!agentRoleId && opts.isolation === 'isolated' && target.modeId ? { modeId: target.modeId } : {}),
      ...(wakeGroupId ? { wakeGroupId } : {}),
      notifyParent: entryNotifyParent,
      label: labelFor(target.provider),
      prompt: trimmed,
      ...(entryContext ? { context: entryContext } : {}),
    }
  })
}

export function pickDefaultCompareWorkers(workers: readonly Agent[], maxCols = 3): string[] {
  if (workers.length <= maxCols) return workers.map((w) => w.id)
  const latestGroup = workers[workers.length - 1]?.lineage?.wakeGroupId
  if (latestGroup) {
    const cohort = workers.filter((w) => w.lineage?.wakeGroupId === latestGroup)
    if (cohort.length >= 2) return cohort.slice(-maxCols).map((w) => w.id)
  }
  return workers.slice(-maxCols).map((w) => w.id)
}

export function toggleCompareWorker(selected: readonly string[], workerId: string, maxCols = 3): string[] {
  if (selected.includes(workerId)) {
    return selected.length <= 1 ? [...selected] : selected.filter((id) => id !== workerId)
  }
  return selected.length < maxCols ? [...selected, workerId] : [...selected.slice(1), workerId]
}

export function resolveSelectiveApplyPaths(
  entries: readonly (string | { path: string })[],
  selectedPaths: readonly string[] | ReadonlySet<string>,
): string[] {
  const chosen: ReadonlySet<string> = Array.isArray(selectedPaths)
    ? new Set(selectedPaths)
    : (selectedPaths as ReadonlySet<string>)
  const out: string[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    const path = typeof entry === 'string' ? entry : entry.path
    if (!chosen.has(path) || seen.has(path)) continue
    seen.add(path)
    out.push(path)
  }
  return out
}

function parseArtifacts(raw: unknown): WorkerArtifact[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((entry): WorkerArtifact | null => {
      if (!entry || typeof entry !== 'object') return null
      const e = entry as Json
      if (typeof e.relativePath !== 'string' || !e.relativePath) return null
      return {
        relativePath: e.relativePath,
        sizeBytes: typeof e.sizeBytes === 'number' ? e.sizeBytes : 0,
        modifiedAt: typeof e.modifiedAt === 'string' ? e.modifiedAt : '',
      }
    })
    .filter((a): a is WorkerArtifact => !!a)
}

function parseArtifactPreview(raw: unknown, fallbackPath?: string): WorkerArtifactPreview | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const f = raw as Json
  const relativePath = typeof f.relativePath === 'string' ? f.relativePath : fallbackPath
  if (typeof relativePath !== 'string' || !relativePath) return undefined
  return {
    relativePath,
    absolutePath: typeof f.absolutePath === 'string' ? f.absolutePath : '',
    content: typeof f.content === 'string' ? f.content : '',
    truncated: f.truncated === true,
    isBinary: f.isBinary === true,
    sizeBytes: typeof f.sizeBytes === 'number' ? f.sizeBytes : 0,
  }
}

export function createOrchestrationActions(deps: OrchestrationDeps) {
  const applyingWorkers = new Set<string>()
  const dismissingAgents = new Set<string>()
  const resumingAgents = new Set<string>()
  const reconcilingParents = new Set<string>()

  const failed = (what: string) => (error: unknown) => {
    deps.notify(`${what}: ${errorMessage(error)}`, 'error')
  }

  const requireSession = (): Session => {
    const s = deps.getSession()
    if (!s) throw new Error(t('Not connected'))
    return s
  }

  async function dispatchMentionedModels(
    parent: Agent,
    targets: readonly DirectModelTarget[],
    prompt: string,
    input?: MentionInput,
  ): Promise<MentionDispatchResult> {
    const s = deps.getSession()
    if (!s || !prompt.trim() || !targets.length) return { created: [], failedTargets: [...targets] }
    const providers = s.store.getState().providers
    const resolveModeId =
      input?.resolveModeId ??
      (deps.defaultMentionMode
        ? (target: DirectModelTarget, provider: Provider) =>
            mentionModeId(parent, target, deps.defaultMentionMode?.(provider))
        : undefined)
    const { created, failedTargets, firstError } = await sendDirectMentions(
      s.client,
      providers,
      parent.id,
      targets,
      prompt,
      resolveModeId ? { ...input, resolveModeId } : input,
    )
    for (const worker of created) s.upsertAgent(worker)
    if (created.length === 1) deps.notify(tf('Sent to {}', providerLabel(providers, created[0].provider)))
    else if (created.length > 1) deps.notify(tf('Sent to {} models', created.length))
    if (firstError) failed(t('Send failed'))(firstError)
    return { created, failedTargets }
  }

  async function sendToWorker(workerId: string, text: string): Promise<boolean> {
    const s = deps.getSession()
    const trimmed = text.trim()
    if (!s || !trimmed) return false
    try {
      await s.client.request('agent.worker.send.request', { workerId, text: trimmed })
      return true
    } catch (error) {
      failed(t('Could not send to worker'))(error)
      return false
    }
  }

  async function stopWorker(workerId: string): Promise<boolean> {
    const s = deps.getSession()
    if (!s) return false
    try {
      await s.client.request('agent.worker.cancel.request', { workerId })
      return true
    } catch (error) {
      failed(t('Could not stop'))(error)
      return false
    }
  }

  async function applyWorkerChanges(
    worker: Agent,
    opts: ApplyWorkerChangesOptions = {},
  ): Promise<ApplyWorkerChangesResult> {
    const s = deps.getSession()
    if (!s || applyingWorkers.has(worker.id)) return { ok: false }
    applyingWorkers.add(worker.id)
    try {
      const payload = await s.client.request(
        'agent.worker.apply.request',
        {
          workerId: worker.id,
          ...(typeof opts.removeWorktree === 'boolean' ? { removeWorktree: opts.removeWorktree } : {}),
          ...(opts.paths && opts.paths.length > 0 ? { paths: opts.paths } : {}),
          ...(opts.overwrite ? { overwrite: true } : {}),
        },
        90_000,
      )
      const parentId = worker.parentId ?? worker.lineage?.parentAgentId
      const parent = parentId ? s.store.getState().agents[parentId] : undefined
      deps.onWorkerApplied?.(worker, parent)
      if (payload.isolation === 'isolated-dir' || Array.isArray(payload.copiedFiles)) {
        const count = Array.isArray(payload.copiedFiles) ? payload.copiedFiles.length : 0
        deps.notify(tf(count === 1 ? 'Copied {} file to workspace' : 'Copied {} files to workspace', count))
      } else {
        const diff = payload.diffStat as { additions?: number; deletions?: number } | undefined
        deps.notify(tf('Applied changes (+{} −{})', diff?.additions ?? 0, diff?.deletions ?? 0))
      }
      return { ok: true }
    } catch (error) {
      const message = errorMessage(error)
      failed(t('Could not apply worker changes'))(error)
      return { ok: false, error: message }
    } finally {
      applyingWorkers.delete(worker.id)
    }
  }

  async function cleanupWorker(workerId: string, force = false): Promise<boolean> {
    const s = deps.getSession()
    if (!s) return false
    try {
      await s.client.request('agent.worker.cleanup.request', { workerId, force }, 60_000)
      deps.onWorkerCleanedUp?.(workerId)
      deps.notify(t('Worker archived'))
      return true
    } catch (error) {
      failed(t('Could not clean up worker'))(error)
      return false
    }
  }

  async function reconcileWorkers(parentId: string, opts: ReconcileWorkersOptions = {}): Promise<void> {
    const s = deps.getSession()
    const key = opts.workerId ? `${parentId}:${opts.workerId}` : parentId
    if (!s || !parentId || reconcilingParents.has(key)) return
    reconcilingParents.add(key)
    try {
      await s.client.request(
        'agent.worker.reconcile.request',
        { parentAgentId: parentId, ...(opts.workerId ? { workerId: opts.workerId } : {}) },
        opts.timeoutMs ?? 20_000,
      )
    } catch {
    } finally {
      reconcilingParents.delete(key)
    }
  }

  async function cleanupSettledWorkers(parentId: string): Promise<number> {
    const s = deps.getSession()
    if (!s) return 0
    try {
      const res = await s.client.request('agent.worker.cleanup_settled.request', { parentAgentId: parentId }, 60_000)
      const ids = Array.isArray(res.cleanedWorkerIds) ? res.cleanedWorkerIds : []
      const failedList = Array.isArray(res.failed) ? (res.failed as { workerId?: string; error?: string }[]) : []
      if (ids.length > 0) {
        deps.notify(tf(ids.length === 1 ? 'Cleaned up {} worktree' : 'Cleaned up {} worktrees', ids.length))
      } else if (failedList.length > 0) {
        deps.notify(failedList[0]?.error || t('Could not clean up worker'))
      }
      return ids.length
    } catch (error) {
      failed(t('Could not clean up worker'))(error)
      return 0
    }
  }

  async function dismissProblemOne(agentId: string, silent: boolean): Promise<{ ok: boolean; error?: unknown }> {
    const s = deps.getSession()
    if (!s || dismissingAgents.has(agentId) || resumingAgents.has(agentId)) return { ok: false }
    dismissingAgents.add(agentId)
    try {
      const payload = await s.client.request('clear_agent_attention', { agentId, dismissCollaboration: true })
      const updated = agentOf(payload.agent)
      if (updated) s.upsertAgent(updated)
      return { ok: true }
    } catch (error) {
      if (!silent) failed(t('Could not clear notification'))(error)
      return { ok: false, error }
    } finally {
      dismissingAgents.delete(agentId)
    }
  }

  async function dismissProblem(agentId: string): Promise<boolean> {
    return (await dismissProblemOne(agentId, false)).ok
  }

  async function dismissAllProblems(agentIds: readonly string[]): Promise<number> {
    const unique = [...new Set(agentIds)]
    if (unique.length === 0) return 0
    const results = await Promise.all(unique.map((id) => dismissProblemOne(id, true)))
    const cleared = results.filter((r) => r.ok).length
    const firstError = results.find((r) => !r.ok && r.error !== undefined)?.error
    if (firstError !== undefined) failed(t('Could not clear notification'))(firstError)
    else if (cleared > 0) deps.notify(t('Notifications cleared'))
    return cleared
  }

  async function resumeCollaboration(agentId: string): Promise<boolean> {
    const s = deps.getSession()
    if (!s || resumingAgents.has(agentId) || dismissingAgents.has(agentId)) return false
    resumingAgents.add(agentId)
    try {
      await s.client.request('agent.inbox.resume.request', { agentId })
      deps.notify(t('Collaboration resumed'))
      return true
    } catch (error) {
      failed(t('Could not resume collaboration'))(error)
      return false
    } finally {
      resumingAgents.delete(agentId)
    }
  }

  async function clearWorkerAttention(workerId: string): Promise<void> {
    const s = deps.getSession()
    if (!s) return
    try {
      await s.client.request('clear_agent_attention', { agentId: workerId })
    } catch {}
  }

  async function fetchWorkerDiff(workerId: string): Promise<WorkerDiffPayload> {
    const s = requireSession()
    const payload = await s.client.request('agent.worker.diff.request', { workerId }, 60_000)
    const files: DiffFile[] = (Array.isArray(payload.files) ? payload.files : [])
      .map(diffFileOf)
      .filter((f): f is DiffFile => !!f)
    const error = errorOf(payload)
    return {
      workerId: typeof payload.workerId === 'string' ? payload.workerId : workerId,
      fromDirty: payload.fromDirty === true,
      files,
      truncated: payload.truncated === true || payload.diffTooLarge === true,
      totalFiles: typeof payload.totalFiles === 'number' ? payload.totalFiles : files.length,
      additions: typeof payload.additions === 'number' ? payload.additions : files.reduce((n, f) => n + f.additions, 0),
      deletions: typeof payload.deletions === 'number' ? payload.deletions : files.reduce((n, f) => n + f.deletions, 0),
      ...(error ? { error } : {}),
    }
  }

  async function fetchWorkerArtifacts(workerId: string, path?: string): Promise<WorkerArtifactsPayload> {
    const s = requireSession()
    const payload = await s.client.request(
      'agent.worker.artifacts.request',
      { workerId, ...(path ? { path } : {}) },
      30_000,
    )
    return {
      workerId: typeof payload.workerId === 'string' ? payload.workerId : workerId,
      runDir: typeof payload.runDir === 'string' ? payload.runDir : '',
      workspaceDir: typeof payload.workspaceDir === 'string' ? payload.workspaceDir : '',
      artifacts: parseArtifacts(payload.artifacts),
      file: parseArtifactPreview(payload.file, path),
    }
  }

  async function readBoardItem(boardId: string, itemId: string): Promise<BoardItemReadPayload> {
    const s = requireSession()
    const payload = await s.client.request('agent.board.read.request', { boardId, itemId }, 30_000)
    const item = boardItemOf(payload.item)
    if (!item) throw new Error(t('Unknown board item'))
    return {
      boardId: typeof payload.boardId === 'string' ? payload.boardId : boardId,
      item,
      absolutePath: typeof payload.absolutePath === 'string' ? payload.absolutePath : '',
      content: typeof payload.content === 'string' ? payload.content : '',
      truncated: payload.truncated === true,
      isBinary: payload.isBinary === true,
      sizeBytes: typeof payload.sizeBytes === 'number' ? payload.sizeBytes : 0,
    }
  }

  async function updateBoardItem(
    boardId: string,
    itemId: string,
    patch: UpdateBoardItemPatch,
  ): Promise<BoardItem | null> {
    const s = deps.getSession()
    if (!s) {
      deps.notify(t('Not connected'), 'error')
      return null
    }
    try {
      const payload = await s.client.request(
        'agent.board.update.request',
        {
          boardId,
          itemId,
          content: patch.content,
          ...(patch.title?.trim() ? { title: patch.title.trim() } : {}),
          ...(patch.summary?.trim() ? { summary: patch.summary.trim() } : {}),
          ...(patch.expectedUpdatedAt ? { expectedUpdatedAt: patch.expectedUpdatedAt } : {}),
        },
        30_000,
      )
      const board = boardOf(payload.board)
      if (board) s.upsertBoard(board)
      const item = boardItemOf(payload.item)
      if (item) deps.onBoardItemUpdated?.(boardId, item)
      deps.notify(t('Saved changes'))
      return item
    } catch (error) {
      failed(t('Could not update shared note'))(error)
      return null
    }
  }

  async function deleteBoardItem(boardId: string, itemId: string): Promise<boolean> {
    const s = deps.getSession()
    if (!s) {
      deps.notify(t('Not connected'), 'error')
      return false
    }
    try {
      const payload = await s.client.request('agent.board.delete.request', { boardId, itemId }, 30_000)
      const board = boardOf(payload.board)
      if (board) s.upsertBoard(board)
      deps.onBoardItemDeleted?.(boardId, itemId)
      deps.notify(t('Removed from shared notes'))
      return true
    } catch (error) {
      failed(t('Could not remove shared note'))(error)
      return false
    }
  }

  async function clearBoard(boardId: string): Promise<boolean> {
    const s = deps.getSession()
    if (!s) {
      deps.notify(t('Not connected'), 'error')
      return false
    }
    try {
      const payload = await s.client.request('agent.board.delete.request', { boardId, clearAll: true }, 30_000)
      const board = boardOf(payload.board)
      if (board) s.upsertBoard(board)
      deps.onBoardCleared?.(boardId)
      deps.notify(t('Cleared shared notes'))
      return true
    } catch (error) {
      failed(t('Could not clear shared notes'))(error)
      return false
    }
  }

  function lastAssistantReply(agentId: string): string {
    const items = deps.getSession()?.store.getState().timelines[agentId]?.items ?? []
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]
      if (it.kind === 'assistant' && it.text.trim()) return it.text.trim()
    }
    return ''
  }

  async function previewRoute(parent: Agent | string, route: RouteSpec): Promise<RoutePreview> {
    const s = requireSession()
    const agentId = typeof parent === 'string' ? parent : parent.id
    const callerProvider = typeof parent === 'string' ? s.store.getState().agents[parent]?.provider : parent.provider
    const payload = await s.client.request(
      'agent.orchestration.route.request',
      { agentId, ...(callerProvider ? { callerProvider } : {}), route },
      15_000,
    )
    const parsed = parseRoutePreview(payload)
    if (!parsed) throw new Error(t('No matching provider available'))
    return parsed
  }

  async function spawnDelegatedWorkers(parent: Agent, opts: SpawnDelegatedWorkersOptions): Promise<Agent[]> {
    const s = deps.getSession()
    if (!s) return []
    const providers = s.store.getState().providers
    const requests = planDelegateSpawns({
      parent,
      prompt: opts.prompt,
      label: opts.label,
      isolation: opts.isolation,
      notifyParent: opts.notifyParent,
      context: opts.context,
      targets: opts.targets,
      route: opts.route,
      providers,
    })
    if (requests.length === 0) return []

    const results = await Promise.allSettled(
      requests.map((body) => s.client.request('agent.worker.spawn.request', body, 60_000)),
    )
    const created: Agent[] = []
    let firstError: unknown = null
    for (const res of results) {
      if (res.status === 'fulfilled') {
        const worker = agentOf(res.value.agent)
        if (worker) {
          s.upsertAgent(worker)
          created.push(worker)
        }
      } else if (!firstError) {
        firstError = res.reason
      }
    }
    if (created.length > 0) {
      if (opts.openView !== false) deps.onWorkerOpened?.(parent.id, created[0].id)
      if (created.length === 1) deps.notify(tf('Delegated to {}', providerLabel(providers, created[0].provider)))
      else deps.notify(tf('Delegated to {} models', created.length))
    }
    if (firstError) failed(t('Could not delegate subtask'))(firstError)
    return created
  }

  const notifyShortcutUnavailable = (
    shortcut: RoleShortcut,
    status: Exclude<ShortcutRoleResolution, { status: 'ready' }>,
  ) => {
    if (deps.onShortcutRoleUnavailable) deps.onShortcutRoleUnavailable(shortcut, status)
    else deps.notify(shortcutRoleUnavailableMessage(shortcut, status), 'error')
  }

  async function spawnShortcutReview(parent: Agent, focus?: string, paths?: string[]): Promise<Agent | null> {
    const s = deps.getSession()
    if (!s) return null
    const providers = s.store.getState().providers
    const resolved = findShortcutRole(providers, 'review', deps.isShortcutProviderReady)
    if (resolved.status !== 'ready') {
      notifyShortcutUnavailable('review', resolved)
      return null
    }
    const { role, provider } = resolved
    const trimmedFocus = focus?.trim()
    const perm = describeRolePermissions(role, provider)
    try {
      const payload = await s.client.request(
        'agent.worker.spawn.request',
        {
          parentAgentId: parent.id,
          to: role.provider,
          agentRoleId: role.id,
          roleShortcut: 'review',
          label: trimmedFocus ? `Review · ${trimmedFocus.slice(0, 42)}` : `Review · ${role.name}`,
          prompt: buildShortcutReviewPrompt(trimmedFocus, paths),
        },
        60_000,
      )
      const worker = agentOf(payload.agent)
      if (worker) {
        s.upsertAgent(worker)
        deps.onWorkerOpened?.(parent.id, worker.id)
        deps.notify(tf('Started @{} ({}) in {}', role.name, t(perm.modeLabel), provider.label))
      }
      return worker
    } catch (error) {
      failed(t('Could not start review'))(error)
      return null
    }
  }

  async function spawnReviewWorker(
    parent: Agent,
    provider: string,
    model?: string,
    focus?: string,
    paths?: string[],
    notifyParent = false,
  ): Promise<Agent | null> {
    const s = deps.getSession()
    if (!s) return null
    const scopeNote =
      paths && paths.length > 0
        ? `\nFocus files:\n${paths
            .slice(0, 30)
            .map((p) => `- ${p}`)
            .join('\n')}`
        : ''
    const focusNote = focus?.trim() ? `\nExtra review focus: ${focus.trim()}` : ''
    const prompt = [
      'Review the current uncommitted changes in this workspace.',
      'Focus on real bugs, logic regressions, edge cases, missing error handling, and security/performance issues.',
      'Skip nitpicks. Group findings by severity with concrete file paths, line numbers, and concise fix suggestions.',
      scopeNote,
      focusNote,
    ]
      .filter(Boolean)
      .join('\n')
    const pLabel = providerLabel(s.store.getState().providers, provider)
    try {
      const payload = await s.client.request(
        'agent.worker.spawn.request',
        {
          parentAgentId: parent.id,
          to: model ? `${provider}:${model}` : provider,
          origin: 'review',
          isolation: 'shared-readonly',
          context: { mode: 'diff' },
          notifyParent,
          label: `Review · ${pLabel}`,
          prompt,
        },
        60_000,
      )
      const worker = agentOf(payload.agent)
      if (worker) {
        s.upsertAgent(worker)
        deps.onWorkerOpened?.(parent.id, worker.id)
        deps.notify(tf('Review started in {}', pLabel))
      }
      return worker
    } catch (error) {
      failed(t('Could not start review'))(error)
      return null
    }
  }

  async function spawnSideChat(
    parent: Agent,
    prompt: string,
    provider?: string,
    model?: string,
  ): Promise<Agent | null> {
    const s = deps.getSession()
    const trimmed = prompt.trim()
    if (!s || !trimmed) return null
    if (!provider) {
      const providers = s.store.getState().providers
      const resolved = findShortcutRole(providers, 'btw', deps.isShortcutProviderReady)
      if (resolved.status !== 'ready') {
        notifyShortcutUnavailable('btw', resolved)
        return null
      }
      const { role, provider: boundProvider } = resolved
      const perm = describeRolePermissions(role, boundProvider)
      try {
        const payload = await s.client.request(
          'agent.worker.spawn.request',
          {
            parentAgentId: parent.id,
            to: role.provider,
            agentRoleId: role.id,
            roleShortcut: 'btw',
            label: trimmed.slice(0, 48),
            prompt: trimmed,
          },
          60_000,
        )
        const worker = agentOf(payload.agent)
        if (worker) {
          s.upsertAgent(worker)
          deps.onWorkerOpened?.(parent.id, worker.id)
          if (!perm.isReadOnly) {
            deps.notify(tf('Started @{} ({}) in {}', role.name, t(perm.modeLabel), boundProvider.label))
          }
        }
        return worker
      } catch (error) {
        failed(t('Could not start side chat'))(error)
        return null
      }
    }
    const targetModel = model ?? (provider === parent.provider ? parent.model : undefined)
    try {
      const payload = await s.client.request(
        'agent.worker.spawn.request',
        {
          parentAgentId: parent.id,
          to: targetModel ? `${provider}:${targetModel}` : provider,
          origin: 'side',
          isolation: 'shared-readonly',
          context: { mode: 'fork' },
          notifyParent: false,
          label: trimmed.slice(0, 48),
          prompt: trimmed,
        },
        60_000,
      )
      const worker = agentOf(payload.agent)
      if (worker) {
        s.upsertAgent(worker)
        deps.onWorkerOpened?.(parent.id, worker.id)
      }
      return worker
    } catch (error) {
      failed(t('Could not start side chat'))(error)
      return null
    }
  }

  async function prepareHandoffBrief(agentId: string): Promise<string> {
    const s = requireSession()
    const payload = await s.client.request('agent.handoff.prepare.request', { agentId }, 30_000)
    return typeof payload.brief === 'string' ? payload.brief : ''
  }

  async function executeHandoff(input: ExecuteHandoffOptions): Promise<Agent | null> {
    const s = requireSession()
    const initialPrompt = input.initialPrompt?.trim() || undefined
    const payload = await s.client.request(
      'agent.handoff.request',
      {
        agentId: input.agentId,
        provider: input.provider,
        ...(input.agentHost ? { agentHost: input.agentHost } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.thinkingOptionId ? { thinkingOptionId: input.thinkingOptionId } : {}),
        ...(input.modeId ? { modeId: input.modeId } : {}),
        mode: input.mode,
        brief: input.brief,
        ...(initialPrompt ? { initialPrompt } : {}),
      },
      60_000,
    )
    const updated = agentOf(payload.agent)
    if (updated) s.upsertAgent(updated)
    const baseLabel = providerLabel(s.store.getState().providers, input.provider)
    const pLabel = input.agentHostName ? `${baseLabel} · ${input.agentHostName}` : baseLabel
    if (input.mode === 'new_conversation' && updated) {
      deps.notify(tf('Started clean conversation in {}', pLabel))
    } else if (updated) {
      void s.loadTimeline(updated.id, { quiet: true })
      deps.notify(tf('Handed off to {}', pLabel))
    }
    return updated
  }

  return {
    dispatchMentionedModels,
    sendToWorker,
    stopWorker,
    applyWorkerChanges,
    cleanupWorker,
    reconcileWorkers,
    cleanupSettledWorkers,
    dismissProblem,
    dismissAllProblems,
    resumeCollaboration,
    clearWorkerAttention,
    fetchWorkerDiff,
    fetchWorkerArtifacts,
    readBoardItem,
    updateBoardItem,
    deleteBoardItem,
    clearBoard,
    lastAssistantReply,
    previewRoute,
    spawnDelegatedWorkers,
    spawnShortcutReview,
    spawnReviewWorker,
    spawnSideChat,
    prepareHandoffBrief,
    executeHandoff,
  }
}
