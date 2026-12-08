// Orchestration UI state and actions: structured handoff dialog, interactive
// supervised worker view, one-click cross-model review, read-only `/btw` side
// chats, worktree apply/cleanup, and collaboration resume.

import { create } from 'zustand'
import { t, tf } from '@/i18n'
import { globalAttentionSummary } from '@aries/core/attention'
import { cleanModelId, type DirectModelTarget, inferMentionIsolation } from '@aries/core/mentions'
import {
  type Agent,
  agentOf,
  type BoardItem,
  boardItemOf,
  boardOf,
  type Provider,
  providerAvailable,
  providerDefaultModel,
  providerFamily,
} from '@aries/core/model'
import { orchestrationTargetOf } from '../pages/agentsLib'
import { usePages } from '../pages/store'
import {
  client,
  failed,
  loadTimeline,
  notify,
  openAgent,
  setPinnedWatchAgent,
  upsertAgent,
  upsertBoard,
  useApp,
} from '@/store/app'
import { closeExplorerTab, EXPLORER_FITS, showExplorerTab, useLayout } from '@/store/layout'
import { viewOf } from '../composer/editor'
import { reloadChanges } from '../review/store'
import { addQuote } from '../timeline/store'

export const WORKERS_PANEL_ID = 'workers'

/** True when the window is wide enough to dock child conversations in the right Explorer pane. */
export const canDockWorkerRight = (): boolean => typeof window !== 'undefined' && window.innerWidth >= EXPLORER_FITS

export type HandoffMode = 'in_place' | 'new_conversation'

export interface HandoffDraft {
  agent: Agent
  provider: string
  model?: string
  thinkingId?: string
  modeId?: string
  mode: HandoffMode
  brief: string
  initialPrompt: string
  hasPrefill?: boolean
  loading: boolean
  submitting: boolean
  error?: string
}

export interface ReviewDialogState {
  agent: Agent
  focus: string
}

export interface SideChatDialogState {
  agent: Agent
  prompt: string
}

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

export type ContextMode = 'clean' | 'brief' | 'attach' | 'diff'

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
  provider: string
  model?: string
  modeId?: string
}

export interface DelegateDialogOptions {
  prompt?: string
  title?: string
  label?: string
  isolation?: 'isolated' | 'readonly'
  contextMode?: ContextMode
  attachments?: ContextAttachment[]
  includeDiff?: boolean
  notifyParent?: boolean
  defaultProviders?: string[]
  defaultTargets?: DirectModelTarget[]
  autoRoute?: boolean
  autoRouteStrategy?: 'different_provider' | 'different_family'
  sourceWorkerId?: string
}

export interface DelegateDialogState extends DelegateDialogOptions {
  agent: Agent
  prompt: string
}

export interface WorkerDiffDialogState {
  worker: Agent
}

export interface BoardPreviewState {
  boardId: string
  item: BoardItem
}

export interface WorkersCompareDialogState {
  parentId: string
  workerIds?: string[]
}

interface OrchestrationState {
  handoff: HandoffDraft | null
  openWorker: { parentId: string; workerId: string } | null
  reviewDialog: ReviewDialogState | null
  sideChatDialog: SideChatDialogState | null
  delegateDialog: DelegateDialogState | null
  workerDiffDialog: WorkerDiffDialogState | null
  boardPreview: BoardPreviewState | null
  compareDialog: WorkersCompareDialogState | null
  /**
   * The subtask trees the user folded or unfolded by hand in the sidebar, by parent conversation.
   * Kept here, not in the row: a row is unmounted while its folder is folded.
   */
  treeExpanded: Record<string, boolean>
}

export const useOrchestration = create<OrchestrationState>(() => ({
  handoff: null,
  openWorker: null,
  reviewDialog: null,
  sideChatDialog: null,
  delegateDialog: null,
  workerDiffDialog: null,
  boardPreview: null,
  compareDialog: null,
  treeExpanded: {},
}))

const set = useOrchestration.setState
const get = useOrchestration.getState
let handoffPrepareSeq = 0
const applyingWorkers = new Set<string>()
const resumingAgents = new Set<string>()

/** Resolves a user-configured default target (`reviewDefault` / `sideChatDefault`) if currently available. */
export function configuredOrchestrationTarget(
  key: 'reviewDefault' | 'sideChatDefault',
  config = usePages.getState().config,
  providers = useApp.getState().providers,
): { provider: string; model?: string } | null {
  const chosen = orchestrationTargetOf(config, key)
  if (!chosen) return null
  const p = providers.find((x) => x.id === chosen.provider && providerAvailable(x))
  if (!p) return null
  return { provider: p.id, model: chosen.model ?? providerDefaultModel(p)?.id }
}

/** Picks a default target provider (preferring an auto-routable, signed-in different provider from `current`). */
export function defaultOtherProvider(currentProvider: string): { provider: string; model?: string } | null {
  const ready = useApp.getState().providers.filter(providerAvailable)
  const routable = ready.filter((p) => p.allowAutoRoute !== false)
  const pool = routable.length > 0 ? routable : ready
  const picked =
    pool.find((p) => p.id !== currentProvider && p.signedIn) ??
    pool.find((p) => p.id !== currentProvider) ??
    pool.find((p) => p.signedIn) ??
    pool[0]
  if (!picked) return null
  const def = providerDefaultModel(picked)
  return { provider: picked.id, model: def?.id }
}

/** Mirrors service `provider::mode_rank` so UI permission previews match backend defaults 1:1. */
export function modeRank(family: string, modeId?: string): number {
  if (!modeId) return 1
  if (family === 'codex') {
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

/** Highest mode of `provider` whose permission rank is at most `maxRank`. */
export function modeForRank(provider: Provider | undefined, maxRank: number): string | undefined {
  if (!provider?.modes.length) return undefined
  const fam = providerFamily(provider.id, [provider])
  let best: { rank: number; id: string } | undefined
  for (const m of provider.modes) {
    const rank = modeRank(fam, m.id)
    if (rank <= maxRank && (!best || rank > best.rank)) {
      best = { rank, id: m.id }
    }
  }
  return best?.id ?? provider.defaultMode ?? provider.modes[0]?.id
}

/** Default permission mode for an isolated worktree worker spawned from `parent`. */
export function defaultWorktreeMode(
  parent: Agent,
  target: Provider | undefined,
  providers: readonly Provider[],
): string | undefined {
  if (!target?.modes.length) return undefined
  const parentFam = providerFamily(parent.provider, providers)
  const parentRank = modeRank(parentFam, parent.modeId)
  return modeForRank(target, Math.max(parentRank, 2))
}

/** Inherited target permission mode when handing off from `source` to `target`. */
export function defaultHandoffMode(
  source: Agent,
  target: Provider | undefined,
  handoffMode: HandoffMode,
  providers: readonly Provider[],
): string | undefined {
  if (!target?.modes.length) return undefined
  const sourceFam = providerFamily(source.provider, providers)
  const sourceRank = modeRank(sourceFam, source.modeId)
  if (sourceRank >= 2) return modeForRank(target, sourceRank)
  if (sourceRank === 0 && handoffMode === 'in_place') {
    const ro = target.capabilities?.readOnlyMode
    if (ro && target.modes.some((m) => m.id === ro)) return ro
    return modeForRank(target, 0)
  }
  return target.defaultMode ?? target.modes[0]?.id
}

/** Opens the structured handoff dialog, optionally pre-filled with `prefillBrief`. */
export function openHandoffDialog(
  agent: Agent,
  targetProvider?: string,
  targetModel?: string,
  mode: HandoffMode = 'in_place',
  prefillBrief?: string,
): void {
  const providers = useApp.getState().providers
  const fallback = defaultOtherProvider(agent.provider)
  const provider = targetProvider || fallback?.provider || agent.provider
  const providerObj = providers.find((p) => p.id === provider)
  const model =
    targetModel ?? providerObj?.models.find((m) => m.isDefault)?.id ?? providerObj?.models[0]?.id ?? fallback?.model
  const thinkingId = providerObj?.models.find((m) => m.id === model)?.defaultThinking
  const modeId = defaultHandoffMode(agent, providerObj, mode, providers)

  const hasPrefill = !!prefillBrief?.trim()
  set({
    handoff: {
      agent,
      provider,
      model,
      thinkingId,
      modeId,
      mode,
      brief: prefillBrief?.trim() ?? '',
      initialPrompt:
        mode === 'new_conversation' && hasPrefill ? 'Implement the plan above cleanly and verify your changes.' : '',
      hasPrefill,
      loading: !hasPrefill,
      submitting: false,
    },
  })

  const seq = ++handoffPrepareSeq
  if (hasPrefill) return

  client
    .request('agent.handoff.prepare.request', { agentId: agent.id }, 30_000)
    .then((p) => {
      const cur = get().handoff
      if (!cur || cur.agent.id !== agent.id || seq !== handoffPrepareSeq) return
      set({
        handoff: {
          ...cur,
          brief: typeof p.brief === 'string' ? p.brief : cur.brief,
          loading: false,
        },
      })
    })
    .catch((err) => {
      const cur = get().handoff
      if (!cur || cur.agent.id !== agent.id || seq !== handoffPrepareSeq) return
      set({
        handoff: {
          ...cur,
          loading: false,
          error: (err as Error).message,
        },
      })
    })
}

export function patchHandoff(patch: Partial<HandoffDraft>): void {
  set((s) => (s.handoff ? { handoff: { ...s.handoff, ...patch } } : s))
}

export function closeHandoffDialog(): void {
  handoffPrepareSeq++
  set({ handoff: null })
}

export async function submitHandoff(): Promise<boolean> {
  const h = get().handoff
  if (!h || h.submitting || h.loading) return false
  patchHandoff({ submitting: true, error: undefined })
  try {
    const payload = await client.request(
      'agent.handoff.request',
      {
        agentId: h.agent.id,
        provider: h.provider,
        model: h.model,
        thinkingOptionId: h.thinkingId,
        modeId: h.modeId,
        mode: h.mode,
        brief: h.brief,
        initialPrompt: h.initialPrompt.trim() || undefined,
      },
      60_000,
    )
    const updated = agentOf(payload.agent)
    if (updated) upsertAgent(updated)
    set({ handoff: null })
    const pLabel = useApp.getState().providers.find((p) => p.id === h.provider)?.label ?? h.provider
    if (h.mode === 'new_conversation' && updated) {
      openAgent(updated.id)
      notify(tf('Started clean conversation in {}', pLabel))
    } else if (updated) {
      void loadTimeline(updated.id, { quiet: true })
      notify(tf('Handed off to {}', pLabel))
    }
    return true
  } catch (error) {
    patchHandoff({ submitting: false, error: (error as Error).message })
    return false
  }
}

export function openWorkerView(parentId: string, workerId: string): void {
  set({ openWorker: { parentId, workerId } })
  setPinnedWatchAgent(workerId)
  void loadTimeline(workerId)
  if (canDockWorkerRight()) {
    const winW = typeof window !== 'undefined' ? window.innerWidth : 1440
    const ideal = Math.max(460, Math.min(620, Math.round(winW * 0.42), winW - 600))
    if (useLayout.getState().rightWidth < Math.min(520, ideal)) {
      useLayout.setState({ rightWidth: ideal })
    }
    showExplorerTab(WORKERS_PANEL_ID)
  }
}

/** Folds or unfolds a parent's subtask tree in the sidebar by hand; `null` leaves it to the default again. */
export function setTreeExpanded(parentId: string, expanded: boolean | null): void {
  const { [parentId]: was, ...rest } = get().treeExpanded
  if (expanded === (was ?? null)) return
  set({ treeExpanded: expanded === null ? rest : { ...rest, [parentId]: expanded } })
}

export function closeWorkerView(reloadParent = false): void {
  const prev = get().openWorker
  set({ openWorker: null })
  setPinnedWatchAgent(null)
  if (useLayout.getState().explorerTabs.includes(WORKERS_PANEL_ID)) {
    closeExplorerTab(WORKERS_PANEL_ID)
  }
  if (reloadParent && prev) void loadTimeline(prev.parentId, { quiet: true })
}

// Keep `openWorker` in sync if the user closes the right-hand Subtask tab with its × button.
useLayout.subscribe((layout, prev) => {
  if (
    prev.explorerTabs.includes(WORKERS_PANEL_ID) &&
    !layout.explorerTabs.includes(WORKERS_PANEL_ID) &&
    get().openWorker &&
    canDockWorkerRight()
  ) {
    set({ openWorker: null })
    setPinnedWatchAgent(null)
  }
})

export function openReviewDialog(agent: Agent, focus = ''): void {
  set({ reviewDialog: { agent, focus } })
}

export function closeReviewDialog(): void {
  set({ reviewDialog: null })
}

export function openSideChatDialog(agent: Agent, prompt = ''): void {
  set({ sideChatDialog: { agent, prompt } })
}

export function closeSideChatDialog(): void {
  set({ sideChatDialog: null })
}

export function openDelegateDialog(agent: Agent, promptOrOpts?: string | DelegateDialogOptions): void {
  const opts: DelegateDialogOptions = typeof promptOrOpts === 'string' ? { prompt: promptOrOpts } : (promptOrOpts ?? {})
  set({
    delegateDialog: {
      ...opts,
      agent,
      prompt: opts.prompt ?? '',
    },
  })
}

export function closeDelegateDialog(): void {
  set({ delegateDialog: null })
}

export function openWorkerDiffDialog(worker: Agent): void {
  set({ workerDiffDialog: { worker } })
}

export function closeWorkerDiffDialog(): void {
  set({ workerDiffDialog: null })
}

export function openBoardItemPreview(boardId: string, item: BoardItem): void {
  set({ boardPreview: { boardId, item } })
}

export function closeBoardItemPreview(): void {
  set({ boardPreview: null })
}

export function openWorkersCompare(parentId: string, workerIds?: string[]): void {
  set({ compareDialog: { parentId, workerIds } })
}

export function closeWorkersCompare(): void {
  set({ compareDialog: null })
}

/** Parses `agent.orchestration.route.response` payload cleanly. */
export function parseRoutePreview(payload: Record<string, unknown>): RoutePreview | null {
  const provider = typeof payload.provider === 'string' ? payload.provider : ''
  if (!provider) return null
  const rawCandidates = Array.isArray(payload.candidates) ? payload.candidates : []
  const candidates: RouteCandidatePreview[] = rawCandidates
    .map((entry): RouteCandidatePreview | null => {
      if (!entry || typeof entry !== 'object') return null
      const c = entry as Record<string, unknown>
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

/** Dry-run Meta-Router preview via `agent.orchestration.route.request`. */
export async function previewRoute(agent: Agent, route: RouteSpec): Promise<RoutePreview> {
  const payload = await client.request(
    'agent.orchestration.route.request',
    {
      agentId: agent.id,
      callerProvider: agent.provider,
      route,
    },
    15_000,
  )
  const parsed = parseRoutePreview(payload)
  if (!parsed) throw new Error(t('No matching provider available'))
  return parsed
}

/** Builds clean forward attachments from a worker's reply and any isolated-dir produced artifacts. */
export function buildForwardAttachments(worker: Agent, reply: string, providerLabel?: string): ContextAttachment[] {
  const out: ContextAttachment[] = []
  const clean = reply.trim()
  if (clean) {
    const who = providerLabel || worker.model || worker.provider
    const name = worker.lineage?.label || worker.title
    out.push({
      kind: 'message',
      label: name ? `${who} · ${name}` : who,
      text: clean,
    })
  }
  const runDir = worker.lineage?.runDir?.replace(/\/+$/, '')
  const artifacts = worker.lineage?.artifacts ?? []
  if (worker.lineage?.isolation === 'isolated-dir' && runDir && artifacts.length > 0) {
    for (const art of artifacts.slice(0, 4)) {
      if (art.relativePath) {
        out.push({ kind: 'file', path: `${runDir}/${art.relativePath}` })
      }
    }
  }
  return out
}

/** Opens the cross-model dialog pre-attached with a message excerpt (Research / Writing / Analysis / Coding). */
export function openAskAnotherModelDialog(agent: Agent, text: string, label?: string): void {
  const clean = text.trim()
  if (!clean) return
  const other = defaultOtherProvider(agent.provider)
  openDelegateDialog(agent, {
    title: t('Ask another model'),
    isolation: 'readonly',
    contextMode: 'attach',
    attachments: [{ kind: 'message', text: clean, label }],
    notifyParent: false,
    defaultProviders: other ? [other.provider] : undefined,
  })
}

/** Opens the cross-model dialog pre-attached with a worker's latest reply + artifacts for 1-click A -> B -> C relay. */
export function openForwardWorkerDialog(parent: Agent, worker: Agent, reply: string): void {
  const providers = useApp.getState().providers
  const pLabel = providers.find((p) => p.id === worker.provider)?.label ?? worker.provider
  const attachments = buildForwardAttachments(worker, reply, pLabel)
  const other = defaultOtherProvider(worker.provider)
  openDelegateDialog(parent, {
    title: t('Forward to another model'),
    isolation: 'readonly',
    contextMode: attachments.length > 0 ? 'attach' : 'clean',
    attachments,
    notifyParent: false,
    defaultProviders: other ? [other.provider] : undefined,
    sourceWorkerId: worker.id,
  })
}

/** Builds 1 or N `agent.worker.spawn.request` payloads (assigning a shared `wakeGroupId` for multi-target fan-out). */
export function planDelegateSpawns(opts: {
  parent: Agent
  prompt: string
  label?: string
  isolation: 'isolated' | 'readonly'
  notifyParent: boolean
  context?: WorkerContextSpec
  targets?: readonly DelegateTargetChoice[]
  route?: RouteSpec
  providers?: readonly Provider[]
  groupIdSeed?: string
}): Record<string, unknown>[] {
  const trimmed = opts.prompt.trim()
  if (!trimmed) return []
  const isolation = opts.isolation === 'readonly' ? 'shared-readonly' : 'isolated'
  const contextPayload = opts.context
    ? {
        mode: opts.context.mode,
        ...(opts.context.attachments && opts.context.attachments.length > 0
          ? { attachments: opts.context.attachments }
          : {}),
        ...(opts.context.includeDiff ? { includeDiff: true } : {}),
      }
    : undefined

  if (opts.route) {
    return [
      {
        parentAgentId: opts.parent.id,
        route: opts.route,
        role: 'worker',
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
    const pLabel = opts.providers?.find((p) => p.id === providerId)?.label ?? providerId
    if (!multi) return baseLabel || trimmed.slice(0, 42)
    return baseLabel ? `${baseLabel} · ${pLabel}` : `${pLabel} · ${trimmed.slice(0, 28)}`
  }

  return targets.map((target) => ({
    parentAgentId: opts.parent.id,
    to: target.model ? `${target.provider}:${target.model}` : target.provider,
    role: 'worker',
    isolation,
    ...(opts.isolation === 'isolated' && target.modeId ? { modeId: target.modeId } : {}),
    ...(wakeGroupId ? { wakeGroupId } : {}),
    notifyParent: opts.notifyParent,
    label: labelFor(target.provider),
    prompt: trimmed,
    ...(contextPayload ? { context: contextPayload } : {}),
  }))
}

/** Picks up to `maxCols` default workers for the side-by-side Compare dialog (preferring the latest parallel cohort). */
export function pickDefaultCompareWorkers(workers: readonly Agent[], maxCols = 3): string[] {
  if (workers.length <= maxCols) return workers.map((w) => w.id)
  const latest = workers[workers.length - 1]
  const latestGroup = latest?.lineage?.wakeGroupId
  if (latestGroup) {
    const cohort = workers.filter((w) => w.lineage?.wakeGroupId === latestGroup)
    if (cohort.length >= 2) return cohort.slice(-maxCols).map((w) => w.id)
  }
  return workers.slice(-maxCols).map((w) => w.id)
}

/** Toggles a worker inside the Compare selection while keeping between 1 and `maxCols` columns active. */
export function toggleCompareWorker(selected: readonly string[], workerId: string, maxCols = 3): string[] {
  if (selected.includes(workerId)) {
    if (selected.length <= 1) return [...selected]
    return selected.filter((id) => id !== workerId)
  }
  if (selected.length < maxCols) return [...selected, workerId]
  return [...selected.slice(1), workerId]
}

/** Spawns 1 or more supervised workers (explicit multi-target fan-out OR Meta-Router auto-route). */
export async function spawnDelegatedWorkers(
  parent: Agent,
  opts: {
    prompt: string
    label?: string
    isolation: 'isolated' | 'readonly'
    notifyParent: boolean
    context?: WorkerContextSpec
    targets?: readonly DelegateTargetChoice[]
    route?: RouteSpec
    /** Whether to immediately dock/open the worker view beside the main conversation (defaults to true). */
    openView?: boolean
  },
): Promise<Agent[]> {
  const providers = useApp.getState().providers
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
    requests.map((body) => client.request('agent.worker.spawn.request', body, 60_000)),
  )
  const created: Agent[] = []
  let firstError: unknown = null
  for (const res of results) {
    if (res.status === 'fulfilled') {
      const worker = agentOf(res.value.agent)
      if (worker) {
        upsertAgent(worker)
        created.push(worker)
      }
    } else if (!firstError) {
      firstError = res.reason
    }
  }
  if (created.length > 0) {
    if (opts.openView !== false) openWorkerView(parent.id, created[0].id)
    if (created.length === 1) {
      const pLabel = providers.find((p) => p.id === created[0].provider)?.label ?? created[0].provider
      notify(tf('Delegated to {}', pLabel))
    } else {
      notify(tf('Delegated to {} models', created.length))
    }
  }
  if (firstError) {
    failed(t('Could not delegate subtask'))(firstError)
  }
  return created
}

export interface MentionDispatchResult {
  created: Agent[]
  failedTargets: DirectModelTarget[]
}

/**
 * Zero-modal direct dispatch for leading `@provider` / `@provider:model`
 * mentions in the main composer (e.g. `@Codex:gpt-5.4 审查 auth.ts` or
 * `@Codex @Gemini 对比方案`).
 * Infers safe isolation (`readonly` for review/Q&A, `isolated` for writes),
 * carries a compact conversation brief, and auto-returns results to the main
 * chat without jarringly hijacking the viewport.
 */
export async function dispatchMentionedModels(
  parent: Agent,
  targets: readonly DirectModelTarget[],
  prompt: string,
): Promise<MentionDispatchResult> {
  const trimmed = prompt.trim()
  if (!trimmed || targets.length === 0) return { created: [], failedTargets: [] }
  const providers = useApp.getState().providers
  const isolation = inferMentionIsolation(trimmed)

  const resolvedTargets: DelegateTargetChoice[] = targets.map((target) => {
    const p = providers.find((x) => x.id === target.provider)
    const defModel = providerDefaultModel(p)?.id
    return {
      provider: target.provider,
      model: target.model || defModel,
      modeId: isolation === 'isolated' ? defaultWorktreeMode(parent, p, providers) : undefined,
    }
  })

  const requests = planDelegateSpawns({
    parent,
    prompt: trimmed,
    isolation,
    notifyParent: true,
    context: { mode: 'brief' },
    targets: resolvedTargets,
    providers,
  })
  if (requests.length === 0) return { created: [], failedTargets: [...targets] }

  const results = await Promise.allSettled(
    requests.map((body) => client.request('agent.worker.spawn.request', body, 60_000)),
  )
  const created: Agent[] = []
  const failedTargets: DirectModelTarget[] = []
  let firstError: unknown = null
  for (let i = 0; i < results.length; i++) {
    const res = results[i]
    if (res.status === 'fulfilled') {
      const worker = agentOf(res.value.agent)
      if (worker) {
        upsertAgent(worker)
        created.push(worker)
      } else {
        failedTargets.push(targets[i])
      }
    } else {
      failedTargets.push(targets[i])
      if (!firstError) firstError = res.reason
    }
  }
  if (created.length === 1) {
    const pLabel = providers.find((p) => p.id === created[0].provider)?.label ?? created[0].provider
    notify(tf('Delegated to {}', pLabel))
  } else if (created.length > 1) {
    notify(tf('Delegated to {} models', created.length))
  }
  if (firstError) {
    failed(t('Could not delegate subtask'))(firstError)
  }
  return { created, failedTargets }
}

/** Spawns a supervised parallel worker (isolated worktree/folder or read-only) docked beside the main thread. */
export async function spawnDelegatedWorker(
  parent: Agent,
  opts: {
    provider: string
    model?: string
    modeId?: string
    prompt: string
    label?: string
    isolation: 'worktree' | 'isolated' | 'readonly'
    notifyParent?: boolean
    context?: WorkerContextSpec
  },
): Promise<Agent | null> {
  const created = await spawnDelegatedWorkers(parent, {
    prompt: opts.prompt,
    label: opts.label,
    isolation: opts.isolation === 'readonly' ? 'readonly' : 'isolated',
    notifyParent: opts.notifyParent ?? true,
    context: opts.context,
    targets: [{ provider: opts.provider, model: opts.model, modeId: opts.modeId }],
  })
  return created[0] ?? null
}

/** Publishes a note, verdict, or file onto the conversation's Shared Collaboration Board. */
export async function publishBoardItem(
  agent: Agent,
  opts: {
    title: string
    kind?: 'note' | 'file' | 'diff' | 'verdict'
    summary?: string
    content?: string
    sourcePath?: string
  },
): Promise<BoardItem | null> {
  try {
    const payload = await client.request(
      'agent.board.publish.request',
      {
        agentId: agent.id,
        title: opts.title,
        kind: opts.kind ?? 'note',
        ...(opts.summary ? { summary: opts.summary } : {}),
        ...(opts.content !== undefined ? { content: opts.content } : {}),
        ...(opts.sourcePath ? { sourcePath: opts.sourcePath } : {}),
      },
      30_000,
    )
    const board = boardOf(payload.board)
    if (board) upsertBoard(board)
    const item = boardItemOf(payload.item)
    notify(t('Saved to shared notes'))
    return item
  } catch (error) {
    failed(t('Could not save shared note'))(error)
    return null
  }
}

/** Updates a text/markdown Shared Note in place (e.g. correcting an off-track AI conclusion). */
export async function updateBoardItem(
  boardId: string,
  itemId: string,
  opts: { content: string; title?: string; summary?: string; expectedUpdatedAt?: string },
): Promise<BoardItem | null> {
  try {
    const payload = await client.request(
      'agent.board.update.request',
      {
        boardId,
        itemId,
        content: opts.content,
        ...(opts.title?.trim() ? { title: opts.title.trim() } : {}),
        ...(opts.summary?.trim() ? { summary: opts.summary.trim() } : {}),
        ...(opts.expectedUpdatedAt ? { expectedUpdatedAt: opts.expectedUpdatedAt } : {}),
      },
      30_000,
    )
    const board = boardOf(payload.board)
    if (board) upsertBoard(board)
    const item = boardItemOf(payload.item)
    if (item && get().boardPreview?.boardId === boardId && get().boardPreview?.item.id === itemId) {
      set({ boardPreview: { boardId, item } })
    }
    notify(t('Saved changes'))
    return item
  } catch (error) {
    failed(t('Could not update shared note'))(error)
    return null
  }
}

/** Deletes a single Shared Note (and removes its backing file on disk so future workers stop reading it). */
export async function deleteBoardItem(boardId: string, itemId: string): Promise<boolean> {
  try {
    const payload = await client.request('agent.board.delete.request', { boardId, itemId }, 30_000)
    const board = boardOf(payload.board)
    if (board) upsertBoard(board)
    if (get().boardPreview?.boardId === boardId && get().boardPreview?.item.id === itemId) {
      closeBoardItemPreview()
    }
    notify(t('Removed from shared notes'))
    return true
  } catch (error) {
    failed(t('Could not remove shared note'))(error)
    return false
  }
}

/** Clears every Shared Note on `boardId` (deleting backing files on disk). */
export async function clearBoard(boardId: string): Promise<boolean> {
  try {
    const payload = await client.request('agent.board.delete.request', { boardId, clearAll: true }, 30_000)
    const board = boardOf(payload.board)
    if (board) upsertBoard(board)
    if (get().boardPreview?.boardId === boardId) {
      closeBoardItemPreview()
    }
    notify(t('Cleared shared notes'))
    return true
  } catch (error) {
    failed(t('Could not clear shared notes'))(error)
    return false
  }
}

/** Quotes a Shared Note into the root conversation's composer as an editable quote strip. */
export function quoteBoardItemToParent(boardId: string, item: BoardItem, content: string): void {
  const clean = content.trim()
  if (!clean) return
  addQuote(boardId, {
    source: item.title?.trim() || t('Shared note'),
    provider: item.provider,
    model: item.model ? cleanModelId(item.model) : undefined,
    kind: 'board',
    text: clean,
  })
  closeBoardItemPreview()
  viewOf(boardId)?.focus()
  notify(t('Added to main composer'))
}

/** Opens the cross-model dialog pre-attached with a Shared Note so another model can verify or challenge it. */
export function openAskFromBoardItem(boardId: string, item: BoardItem): void {
  const parent = useApp.getState().agents[boardId]
  if (!parent) return
  const other = defaultOtherProvider(item.provider || parent.provider)
  closeBoardItemPreview()
  openDelegateDialog(parent, {
    title: t('Ask another model'),
    isolation: 'readonly',
    contextMode: 'attach',
    attachments: [{ kind: 'board', itemId: item.id }],
    notifyParent: false,
    defaultProviders: other ? [other.provider] : undefined,
  })
}

/** Spawns a read-only cross-model reviewer on the same workspace (sees uncommitted diffs). */
export async function spawnReviewWorker(
  parent: Agent,
  provider: string,
  model?: string,
  focus?: string,
  paths?: string[],
  notifyParent = false,
): Promise<Agent | null> {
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
  const pLabel = useApp.getState().providers.find((p) => p.id === provider)?.label ?? provider
  try {
    const payload = await client.request(
      'agent.worker.spawn.request',
      {
        parentAgentId: parent.id,
        to: model ? `${provider}:${model}` : provider,
        role: 'reviewer',
        isolation: 'shared-readonly',
        notifyParent,
        label: `Review · ${pLabel}`,
        prompt,
      },
      60_000,
    )
    const worker = agentOf(payload.agent)
    if (worker) {
      upsertAgent(worker)
      openWorkerView(parent.id, worker.id)
      notify(tf('Review started in {}', pLabel))
    }
    return worker
  } catch (error) {
    failed(t('Could not start review'))(error)
    return null
  }
}

/** Spawns a read-only `/btw` side chat in the same workspace without touching files or main context. */
export async function spawnSideChat(
  parent: Agent,
  prompt: string,
  provider?: string,
  model?: string,
): Promise<Agent | null> {
  const trimmed = prompt.trim()
  if (!trimmed) {
    openSideChatDialog(parent, '')
    return null
  }
  const configured = !provider ? configuredOrchestrationTarget('sideChatDefault') : null
  const targetProvider = provider || configured?.provider || parent.provider
  const targetModel =
    model ??
    (!provider && configured?.model ? configured.model : undefined) ??
    (targetProvider === parent.provider ? parent.model : undefined)
  try {
    const payload = await client.request(
      'agent.worker.spawn.request',
      {
        parentAgentId: parent.id,
        to: targetModel ? `${targetProvider}:${targetModel}` : targetProvider,
        role: 'side',
        isolation: 'shared-readonly',
        notifyParent: false,
        label: trimmed.slice(0, 48),
        prompt: trimmed,
      },
      60_000,
    )
    const worker = agentOf(payload.agent)
    if (worker) {
      upsertAgent(worker)
      openWorkerView(parent.id, worker.id)
    }
    return worker
  } catch (error) {
    failed(t('Could not start side chat'))(error)
    return null
  }
}

/** Applies a worktree worker's diff or copies an isolated-dir worker's files into its parent's workspace. */
export async function applyWorkerChanges(
  worker: Agent,
  removeWorktree?: boolean,
  paths?: string[],
  overwrite = false,
): Promise<{ ok: boolean; error?: string }> {
  if (applyingWorkers.has(worker.id)) return { ok: false }
  applyingWorkers.add(worker.id)
  try {
    const payload = await client.request(
      'agent.worker.apply.request',
      {
        workerId: worker.id,
        ...(typeof removeWorktree === 'boolean' ? { removeWorktree } : {}),
        ...(paths && paths.length > 0 ? { paths } : {}),
        ...(overwrite ? { overwrite: true } : {}),
      },
      90_000,
    )
    const parent = worker.parentId ? useApp.getState().agents[worker.parentId] : undefined
    const cwd = parent?.cwd ?? worker.cwd
    if (cwd) reloadChanges(cwd)
    if (payload.isolation === 'isolated-dir' || Array.isArray(payload.copiedFiles)) {
      const count = Array.isArray(payload.copiedFiles) ? payload.copiedFiles.length : 0
      notify(tf(count === 1 ? 'Copied {} file to workspace' : 'Copied {} files to workspace', count))
    } else {
      const diff = payload.diffStat as { additions?: number; deletions?: number } | undefined
      const add = diff?.additions ?? 0
      const del = diff?.deletions ?? 0
      notify(tf('Applied changes (+{} −{})', add, del))
    }
    return { ok: true }
  } catch (error) {
    failed(t('Could not apply worker changes'))(error)
    return { ok: false, error: (error as Error).message }
  } finally {
    applyingWorkers.delete(worker.id)
  }
}

/** Safely cleans up a worker worktree and archives the worker. */
export async function cleanupWorker(workerId: string, force = false): Promise<boolean> {
  try {
    await client.request('agent.worker.cleanup.request', { workerId, force }, 60_000)
    if (get().openWorker?.workerId === workerId) closeWorkerView()
    notify(t('Worker archived'))
    return true
  } catch (error) {
    failed(t('Could not clean up worker'))(error)
    return false
  }
}

const reconcilingParents = new Set<string>()

/** Silently reconciles worktree workers against the parent repo so manually applied or merged worktrees settle automatically. */
export async function reconcileWorkers(parentAgentId: string): Promise<void> {
  if (!parentAgentId || reconcilingParents.has(parentAgentId)) return
  reconcilingParents.add(parentAgentId)
  try {
    await client.request('agent.worker.reconcile.request', { parentAgentId }, 20_000)
  } catch {
    // Non-fatal background check.
  } finally {
    reconcilingParents.delete(parentAgentId)
  }
}

/** One-click reclamation of all settled/applied worktrees under a parent conversation. */
export async function cleanupSettledWorkers(parentAgentId: string): Promise<number> {
  try {
    const res = await client.request('agent.worker.cleanup_settled.request', { parentAgentId }, 60_000)
    const ids = Array.isArray(res.cleanedWorkerIds) ? res.cleanedWorkerIds : []
    const failedList = Array.isArray(res.failed) ? (res.failed as { workerId?: string; error?: string }[]) : []
    if (ids.length > 0) {
      notify(tf(ids.length === 1 ? 'Cleaned up {} worktree' : 'Cleaned up {} worktrees', ids.length))
    } else if (failedList.length > 0) {
      notify(failedList[0]?.error || t('Could not clean up worker'))
    }
    return ids.length
  } catch (error) {
    failed(t('Could not clean up worker'))(error)
    return 0
  }
}

/** Resumes collaboration / clears circuit breaker and flushes waiting inbox deliveries. */
export async function resumeCollaboration(agentId: string): Promise<boolean> {
  if (resumingAgents.has(agentId)) return false
  resumingAgents.add(agentId)
  try {
    await client.request('agent.inbox.resume.request', { agentId })
    notify(t('Collaboration resumed'))
    return true
  } catch (error) {
    failed(t('Could not resume collaboration'))(error)
    return false
  } finally {
    resumingAgents.delete(agentId)
  }
}

/** Sends a worker's findings (review, side-chat, or subtask output) back to the parent composer as an editable quote strip. */
export function sendWorkerFeedbackToParent(parentId: string, worker: Agent, words: string, closeAfter = false): void {
  const clean = words.trim()
  if (!clean) {
    notify(t('No reply from this worker yet'))
    return
  }
  const source =
    worker.lineage?.label?.trim() ||
    (worker.lineage?.role === 'reviewer'
      ? t('Review feedback')
      : worker.lineage?.role === 'side'
        ? t('Side chat note')
        : t('Worker output'))
  addQuote(parentId, {
    source,
    provider: worker.provider,
    model: worker.model ? cleanModelId(worker.model) : undefined,
    kind: worker.lineage?.role || 'worker',
    text: clean,
  })
  if (closeAfter) closeWorkerView()
  viewOf(parentId)?.focus()
  notify(t('Added to main composer'))
}

/** Helper to read the latest assistant reply text of `agentId` from timeline state. */
export function lastAssistantReply(agentId: string): string {
  const items = useApp.getState().timelines[agentId]?.items ?? []
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === 'assistant' && it.text.trim()) return it.text.trim()
  }
  return ''
}

export { globalAttentionSummary }

/** Sends a follow-up message directly to a supervised worker (`agent.worker.send.request`). */
export async function sendToWorker(workerId: string, text: string): Promise<boolean> {
  const trimmed = text.trim()
  if (!trimmed) return false
  try {
    await client.request('agent.worker.send.request', { workerId, text: trimmed })
    return true
  } catch (error) {
    failed(t('Could not send to worker'))(error)
    return false
  }
}
