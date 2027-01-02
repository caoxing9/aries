import { create } from 'zustand'
import { cleanModelId } from '@aries/core/mentions'
import { type Agent, type BoardItem, isSupervisedWorker, type Provider, providerAvailable } from '@aries/core/model'
import {
  type ApplyWorkerChangesOptions,
  type ApplyWorkerChangesResult,
  type ContextAttachment,
  type ContextMode,
  createOrchestrationActions,
  defaultHandoffMode,
  defaultOtherProvider as coreDefaultOtherProvider,
  findShortcutRole,
  type HandoffMode,
  type RoleShortcut,
  type ShortcutRoleResolution,
  shortcutRoleUnavailableMessage,
} from '@aries/core/orchestration'
import { type ChildRef } from '@aries/core/subagents'
import { t } from '@/i18n'
import { loadTimeline, notify, openAgent, session, setPinnedWatchAgent, showPage, useApp } from '@/store/app'
import { closeExplorerTab, EXPLORER_FITS, showExplorerTab, useLayout } from '@/store/layout'
import { useSettings } from '@/store/settings'
import { resolveDefaultMode } from '../composer/controls'
import { viewOf } from '../composer/editor'
import { closeSubagent, openSubagent, useConversation } from '../conversation/store'
import { remoteProvidersOf } from '../hosts/borrow'
import { useHosts } from '../hosts/store'
import { usePages } from '../pages/store'
import { reloadChanges } from '../review/store'
import { addQuote } from '../timeline/store'

export { globalAttentionSummary } from '@aries/core/attention'
export {
  type ApplyWorkerChangesOptions,
  type ApplyWorkerChangesResult,
  type BoardItemReadPayload,
  buildShortcutReviewPrompt,
  type ConfiguredAgentRole,
  type ContextAttachment,
  type ContextMode,
  defaultHandoffMode,
  type DelegateRoleState,
  type DelegateSpawnEntry,
  type DelegateTargetChoice,
  describeRolePermissions,
  findRoleById,
  findShortcutRole,
  type HandoffMode,
  type MentionDispatchResult,
  modeForRank,
  modeRank,
  ORCHESTRATION_LIMITS,
  type OrchestrationLimitKey,
  parseOrchestrationLimitInput,
  parseRoutePreview,
  pickDefaultCompareWorkers,
  planDelegateSpawns,
  resolveDelegateRoleState,
  resolveOrchestrationLimit,
  resolveSelectiveApplyPaths,
  type RoleContext,
  type RolePermissionInfo,
  type RoleShortcut,
  type RoleWorkspace,
  type RouteCandidatePreview,
  type RoutePreview,
  type RouteSpec,
  type RouteStrategy,
  type ShortcutRoleResolution,
  shortcutRoleUnavailableMessage,
  toggleCompareWorker,
  type WorkerArtifactPreview,
  type WorkerArtifactsPayload,
  type WorkerContextSpec,
  type WorkerDiffPayload,
} from '@aries/core/orchestration'

export const WORKERS_PANEL_ID = 'workers'

export const canDockWorkerRight = (): boolean => typeof window !== 'undefined' && window.innerWidth >= EXPLORER_FITS

export interface HandoffDraft {
  agent: Agent
  agentHost: string | null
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
  autoRoute?: boolean
  autoRouteStrategy?: 'different_provider' | 'different_family'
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

export const openReviewDialog = (agent: Agent, focus = ''): void => set({ reviewDialog: { agent, focus } })
export const closeReviewDialog = (): void => set({ reviewDialog: null })
export const openSideChatDialog = (agent: Agent, prompt = ''): void => set({ sideChatDialog: { agent, prompt } })
export const closeSideChatDialog = (): void => set({ sideChatDialog: null })
export const closeDelegateDialog = (): void => set({ delegateDialog: null })
export const openWorkerDiffDialog = (worker: Agent): void => set({ workerDiffDialog: { worker } })
export const closeWorkerDiffDialog = (): void => set({ workerDiffDialog: null })
export const openBoardItemPreview = (boardId: string, item: BoardItem): void => set({ boardPreview: { boardId, item } })
export const closeBoardItemPreview = (): void => set({ boardPreview: null })
export const openWorkersCompare = (parentId: string, workerIds?: string[]): void =>
  set({ compareDialog: { parentId, workerIds } })
export const closeWorkersCompare = (): void => set({ compareDialog: null })

export function openDelegateDialog(agent: Agent, promptOrOpts?: string | DelegateDialogOptions): void {
  const opts: DelegateDialogOptions = typeof promptOrOpts === 'string' ? { prompt: promptOrOpts } : (promptOrOpts ?? {})
  set({ delegateDialog: { ...opts, agent, prompt: opts.prompt ?? '' } })
}

export const openRolesSettings = (): void => showPage('settings', { tab: 'roles' })

export function isShortcutProviderReady(
  provider: Provider,
  diagnostics: ReturnType<typeof usePages.getState>['diagnostics'] = usePages.getState().diagnostics,
): boolean {
  if (!providerAvailable(provider)) return false
  const diagnostic = diagnostics[provider.id]
  if (diagnostic && diagnostic !== 'loading' && diagnostic.login) {
    return diagnostic.login.signedIn
  }
  return true
}

export function resolveShortcutRole(
  providers: readonly Provider[],
  shortcut: RoleShortcut,
  diagnostics: ReturnType<typeof usePages.getState>['diagnostics'] = usePages.getState().diagnostics,
): ShortcutRoleResolution {
  return findShortcutRole(providers, shortcut, (provider) => isShortcutProviderReady(provider, diagnostics))
}

export function notifyShortcutRoleUnavailable(
  shortcut: RoleShortcut,
  status: Exclude<ShortcutRoleResolution, { status: 'ready' }>,
): void {
  notify(shortcutRoleUnavailableMessage(shortcut, status), 'error', {
    label: t('Open Roles'),
    run: openRolesSettings,
  })
}

const actions = createOrchestrationActions({
  getSession: () => session,
  notify,
  defaultMentionMode: (provider) => resolveDefaultMode(provider, useSettings.getState().defaultPermission),
  isShortcutProviderReady: (provider) => isShortcutProviderReady(provider),
  onShortcutRoleUnavailable: notifyShortcutRoleUnavailable,
  onWorkerApplied: (worker, parent) => {
    const cwd = parent?.cwd ?? worker.cwd
    if (cwd) reloadChanges(cwd)
  },
  onWorkerOpened: (parentId, workerId) => openWorkerView(parentId, workerId),
  onWorkerCleanedUp: (workerId) => {
    if (get().openWorker?.workerId === workerId) closeWorkerView()
    if (get().workerDiffDialog?.worker.id === workerId) closeWorkerDiffDialog()
    const compare = get().compareDialog
    if (compare?.workerIds?.includes(workerId)) {
      const next = compare.workerIds.filter((id) => id !== workerId)
      set({ compareDialog: next.length ? { ...compare, workerIds: next } : null })
    }
  },
  onBoardItemUpdated: (boardId, item) => {
    if (get().boardPreview?.boardId === boardId && get().boardPreview?.item.id === item.id) {
      set({ boardPreview: { boardId, item } })
    }
  },
  onBoardItemDeleted: (boardId, itemId) => {
    if (get().boardPreview?.boardId === boardId && get().boardPreview?.item.id === itemId) {
      closeBoardItemPreview()
    }
  },
  onBoardCleared: (boardId) => {
    if (get().boardPreview?.boardId === boardId) closeBoardItemPreview()
  },
})

export const {
  dispatchMentionedModels,
  sendToWorker,
  stopWorker,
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
} = actions

export function applyWorkerChanges(
  worker: Agent,
  removeWorktreeOrOpts?: boolean | ApplyWorkerChangesOptions,
  paths?: string[],
  overwrite = false,
): Promise<ApplyWorkerChangesResult> {
  const opts: ApplyWorkerChangesOptions =
    typeof removeWorktreeOrOpts === 'object' && removeWorktreeOrOpts !== null
      ? removeWorktreeOrOpts
      : {
          ...(typeof removeWorktreeOrOpts === 'boolean' ? { removeWorktree: removeWorktreeOrOpts } : {}),
          ...(paths ? { paths } : {}),
          ...(overwrite ? { overwrite } : {}),
        }
  return actions.applyWorkerChanges(worker, opts)
}

export function defaultOtherProvider(
  currentProvider: string,
  providers: readonly Provider[] = useApp.getState().providers,
): { provider: string; model?: string } | null {
  return coreDefaultOtherProvider(currentProvider, providers)
}

export function openHandoffDialog(
  agent: Agent,
  targetProvider?: string,
  targetModel?: string,
  mode: HandoffMode = 'in_place',
  prefillBrief?: string,
  targetHost?: string | null,
): void {
  const localProviders = useApp.getState().providers
  const agentHost = targetHost ?? null
  let provider: string
  let model: string | undefined
  let thinkingId: string | undefined
  let modeId: string | undefined

  if (agentHost) {
    const remoteProviders = remoteProvidersOf(agentHost)
    const trusted = useHosts.getState().state?.lenders.find((h) => h.id === agentHost)?.trusted === true
    const providerObj =
      (targetProvider ? remoteProviders.find((p) => p.id === targetProvider) : undefined) ?? remoteProviders[0]
    provider = providerObj?.id ?? targetProvider ?? 'claude'
    const def = providerObj?.models.find((m) => m.isDefault) ?? providerObj?.models[0]
    model = targetModel ?? def?.id
    const modelObj = providerObj?.models.find((m) => m.id === model)
    thinkingId =
      providerObj?.defaultThinking && model === providerObj.defaultModel
        ? providerObj.defaultThinking
        : modelObj?.defaultThinking
    modeId = defaultHandoffMode(agent, providerObj, mode, [...localProviders, ...remoteProviders], trusted ? 4 : 3)
  } else {
    const sameLocal =
      agent.agentHostId && !targetProvider
        ? localProviders.find((p) => p.id === agent.provider && providerAvailable(p))
        : undefined
    const fallback = defaultOtherProvider(agent.provider, localProviders)
    provider = targetProvider || sameLocal?.id || fallback?.provider || agent.provider
    const providerObj = localProviders.find((p) => p.id === provider)
    model =
      targetModel ?? providerObj?.models.find((m) => m.isDefault)?.id ?? providerObj?.models[0]?.id ?? fallback?.model
    const modelObj = providerObj?.models.find((m) => m.id === model)
    thinkingId =
      providerObj?.defaultThinking && model === providerObj.defaultModel
        ? providerObj.defaultThinking
        : modelObj?.defaultThinking
    modeId = defaultHandoffMode(agent, providerObj, mode, localProviders)
  }

  const hasPrefill = !!prefillBrief?.trim()
  set({
    handoff: {
      agent,
      agentHost,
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

  actions
    .prepareHandoffBrief(agent.id)
    .then((brief) => {
      const cur = get().handoff
      if (!cur || cur.agent.id !== agent.id || seq !== handoffPrepareSeq) return
      set({ handoff: { ...cur, brief: brief || cur.brief, loading: false } })
    })
    .catch((err) => {
      const cur = get().handoff
      if (!cur || cur.agent.id !== agent.id || seq !== handoffPrepareSeq) return
      set({ handoff: { ...cur, loading: false, error: (err as Error).message } })
    })
}

export const patchHandoff = (patch: Partial<HandoffDraft>): void =>
  set((s) => (s.handoff ? { handoff: { ...s.handoff, ...patch } } : s))

export function closeHandoffDialog(): void {
  handoffPrepareSeq++
  set({ handoff: null })
}

export async function submitHandoff(): Promise<boolean> {
  const h = get().handoff
  if (!h || h.submitting || h.loading) return false
  patchHandoff({ submitting: true, error: undefined })
  try {
    const agentHostName = h.agentHost
      ? useHosts.getState().state?.lenders.find((x) => x.id === h.agentHost)?.name
      : undefined
    const updated = await actions.executeHandoff({
      agentId: h.agent.id,
      provider: h.provider,
      agentHost: h.agentHost,
      agentHostName,
      model: h.model,
      thinkingOptionId: h.thinkingId,
      modeId: h.modeId,
      mode: h.mode,
      brief: h.brief,
      initialPrompt: h.initialPrompt,
    })
    set({ handoff: null })
    if (h.mode === 'new_conversation' && updated) openAgent(updated.id)
    return true
  } catch (error) {
    patchHandoff({ submitting: false, error: (error as Error).message })
    return false
  }
}

function dockRightChildPanel(): void {
  if (!canDockWorkerRight()) return
  const winW = typeof window !== 'undefined' ? window.innerWidth : 1440
  const ideal = Math.max(460, Math.min(620, Math.round(winW * 0.42), winW - 600))
  if (useLayout.getState().rightWidth < Math.min(520, ideal)) {
    useLayout.setState({ rightWidth: ideal })
  }
  showExplorerTab(WORKERS_PANEL_ID)
}

export function openWorkerView(parentId: string, workerId: string): void {
  if (useConversation.getState().openSub) closeSubagent()
  set({ openWorker: { parentId, workerId } })
  setPinnedWatchAgent(workerId)
  void loadTimeline(workerId)
  if (useApp.getState().agents[workerId]?.requiresAttention) {
    void actions.clearWorkerAttention(workerId)
  }
  dockRightChildPanel()
}

export function openSubagentView(parentId: string, subagentId: string): void {
  if (get().openWorker) {
    set({ openWorker: null })
    setPinnedWatchAgent(null)
  }
  openSubagent(parentId, subagentId)
  dockRightChildPanel()
}

export function openChildView(ref: ChildRef): void {
  if (ref.kind === 'worker') openWorkerView(ref.parentId, ref.id)
  else openSubagentView(ref.parentId, ref.id)
}

export function setTreeExpanded(parentId: string, expanded: boolean | null): void {
  const { [parentId]: was, ...rest } = get().treeExpanded
  if (expanded === (was ?? null)) return
  set({ treeExpanded: expanded === null ? rest : { ...rest, [parentId]: expanded } })
}

export function closeWorkerView(reloadParent = false): void {
  const prev = get().openWorker
  const prevSub = useConversation.getState().openSub
  set({ openWorker: null })
  setPinnedWatchAgent(null)
  if (prevSub) closeSubagent()
  if (useLayout.getState().explorerTabs.includes(WORKERS_PANEL_ID)) {
    closeExplorerTab(WORKERS_PANEL_ID)
  }
  if (reloadParent && (prev || prevSub)) void loadTimeline((prev?.parentId ?? prevSub?.parentId)!, { quiet: true })
}

useLayout.subscribe((layout, prev) => {
  if (
    prev.explorerTabs.includes(WORKERS_PANEL_ID) &&
    !layout.explorerTabs.includes(WORKERS_PANEL_ID) &&
    canDockWorkerRight()
  ) {
    if (get().openWorker) {
      set({ openWorker: null })
      setPinnedWatchAgent(null)
    }
    if (useConversation.getState().openSub) closeSubagent()
  }
})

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

export function currentReviewAgent(
  workspaceId: string,
  { view, drafting, agents }: ReturnType<typeof useApp.getState>,
): Agent | undefined {
  if (view.kind !== 'workspace' || view.workspaceId !== workspaceId || drafting === workspaceId) return
  const agent = view.agentId ? agents[view.agentId] : undefined
  if (!agent || agent.workspaceId !== workspaceId || agent.archived || isSupervisedWorker(agent)) return
  return agent
}

export function currentReviewProvider(
  agent: Agent,
  providers: Provider[],
  diagnostics: ReturnType<typeof usePages.getState>['diagnostics'],
): Provider | undefined {
  const provider = providers.find((item) => item.id === agent.provider)
  if (!provider || !providerAvailable(provider) || !provider.capabilities?.enforcesReadOnly) return
  const diagnostic = diagnostics[provider.id]
  if (diagnostic && diagnostic !== 'loading' && diagnostic.login) {
    return diagnostic.login.signedIn ? provider : undefined
  }
  return provider.signedIn || agent.status !== 'error' ? provider : undefined
}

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
  return actions.spawnSideChat(parent, trimmed, provider, model)
}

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
