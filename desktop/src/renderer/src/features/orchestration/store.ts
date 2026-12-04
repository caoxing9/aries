// Orchestration UI state and actions: structured handoff dialog, interactive
// supervised worker view, one-click cross-model review, read-only `/btw` side
// chats, worktree apply/cleanup, and collaboration resume.

import { create } from 'zustand'
import { t, tf } from '@/i18n'
import {
  type Agent,
  agentOf,
  type BoardItem,
  isSupervisedWorker,
  type Provider,
  providerAvailable,
  providerFamily,
} from '@aries/core/model'
import { client, failed, loadTimeline, notify, openAgent, setPinnedWatchAgent, upsertAgent, useApp } from '@/store/app'
import { closeExplorerTab, EXPLORER_FITS, showExplorerTab, useLayout } from '@/store/layout'
import { viewOf } from '../composer/editor'
import { reloadChanges } from '../review/store'
import { quoteInComposer } from '../conversation/MessageActions'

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

export interface DelegateDialogState {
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

interface OrchestrationState {
  handoff: HandoffDraft | null
  openWorker: { parentId: string; workerId: string } | null
  reviewDialog: ReviewDialogState | null
  sideChatDialog: SideChatDialogState | null
  delegateDialog: DelegateDialogState | null
  workerDiffDialog: WorkerDiffDialogState | null
  boardPreview: BoardPreviewState | null
}

export const useOrchestration = create<OrchestrationState>(() => ({
  handoff: null,
  openWorker: null,
  reviewDialog: null,
  sideChatDialog: null,
  delegateDialog: null,
  workerDiffDialog: null,
  boardPreview: null,
}))

const set = useOrchestration.setState
const get = useOrchestration.getState
let handoffPrepareSeq = 0
const applyingWorkers = new Set<string>()
const resumingAgents = new Set<string>()

/** Picks a default target provider (preferring a different signed-in provider from `current`). */
export function defaultOtherProvider(currentProvider: string): { provider: string; model?: string } | null {
  const ready = useApp.getState().providers.filter(providerAvailable)
  const picked =
    ready.find((p) => p.id !== currentProvider && p.signedIn) ??
    ready.find((p) => p.id !== currentProvider) ??
    ready.find((p) => p.signedIn) ??
    ready[0]
  if (!picked) return null
  const def = picked.models.find((m) => m.isDefault) ?? picked.models[0]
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
    if (useLayout.getState().rightWidth < 400) useLayout.setState({ rightWidth: 440 })
    showExplorerTab(WORKERS_PANEL_ID)
  }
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

export function openDelegateDialog(agent: Agent, prompt = ''): void {
  set({ delegateDialog: { agent, prompt } })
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

/** Spawns a supervised parallel worker (isolated worktree or read-only) docked beside the main thread. */
export async function spawnDelegatedWorker(
  parent: Agent,
  opts: {
    provider: string
    model?: string
    modeId?: string
    prompt: string
    label?: string
    isolation: 'worktree' | 'readonly'
  },
): Promise<Agent | null> {
  const trimmed = opts.prompt.trim()
  if (!trimmed) return null
  const pLabel = useApp.getState().providers.find((p) => p.id === opts.provider)?.label ?? opts.provider
  try {
    const payload = await client.request(
      'agent.worker.spawn.request',
      {
        parentAgentId: parent.id,
        to: opts.model ? `${opts.provider}:${opts.model}` : opts.provider,
        role: 'worker',
        isolation: opts.isolation === 'readonly' ? 'shared-readonly' : 'isolated',
        ...(opts.isolation === 'worktree' && opts.modeId ? { modeId: opts.modeId } : {}),
        notifyParent: true,
        label: opts.label?.trim() || trimmed.slice(0, 42),
        prompt: trimmed,
      },
      60_000,
    )
    const worker = agentOf(payload.agent)
    if (worker) {
      upsertAgent(worker)
      openWorkerView(parent.id, worker.id)
      notify(tf('Delegated to {}', pLabel))
    }
    return worker
  } catch (error) {
    failed(t('Could not delegate subtask'))(error)
    return null
  }
}

/** Spawns a read-only cross-model reviewer on the same workspace (sees uncommitted diffs). */
export async function spawnReviewWorker(
  parent: Agent,
  provider: string,
  model?: string,
  focus?: string,
  paths?: string[],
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
        notifyParent: false,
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
  const targetProvider = provider || parent.provider
  const targetModel = model ?? (targetProvider === parent.provider ? parent.model : undefined)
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
  removeWorktree = false,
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
        removeWorktree,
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

/** Sends a worker's findings (review or side-chat excerpt) back to the parent composer so user can approve & send. */
export function sendWorkerFeedbackToParent(parentId: string, worker: Agent, words: string, closeAfter = false): void {
  const clean = words.trim()
  if (!clean) {
    notify(t('No reply from this worker yet'))
    return
  }
  const fam = providerFamily(worker.provider, useApp.getState().providers)
  const tag = worker.lineage?.role === 'reviewer' ? t('Review feedback') : t('Side chat note')
  const source = `${tag} (${worker.model || worker.provider || fam}):`
  quoteInComposer(parentId, clean, source)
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

/** Computes all attention items across non-archived conversations and supervised workers. */
export function globalAttentionSummary(agents: Record<string, Agent>): {
  decisions: { agent: Agent; parent?: Agent; permission: Agent['pending'][number] }[]
  problems: Agent[]
  readyWorkers: Agent[]
  doneConversations: Agent[]
} {
  const decisions: { agent: Agent; parent?: Agent; permission: Agent['pending'][number] }[] = []
  const problems: Agent[] = []
  const readyWorkers: Agent[] = []
  const doneConversations: Agent[] = []

  for (const a of Object.values(agents)) {
    if (a.archived) continue
    const parent = a.parentId ? agents[a.parentId] : undefined
    for (const permission of a.pending) {
      decisions.push({ agent: a, parent, permission })
    }
    const breakerTripped = (a.consecutiveWorkerFailures ?? 0) >= 3
    if ((a.requiresAttention && a.status === 'error') || a.collaborationStopped || breakerTripped) {
      problems.push(a)
    }
    const isSupervised = isSupervisedWorker(a)
    if (isSupervised && a.status === 'idle') {
      const hasUnappliedWorktree =
        a.lineage?.isolation === 'worktree' &&
        !a.lineage.appliedAt &&
        !a.lineage.worktreeRemoved &&
        ((a.lineage.diffStat?.files.length ?? 0) > 0 || (a.lineage.diffStat?.additions ?? 0) > 0)
      const hasUnappliedArtifacts =
        a.lineage?.isolation === 'isolated-dir' &&
        !a.lineage.appliedAt &&
        !a.lineage.worktreeRemoved &&
        (a.lineage.artifacts?.length ?? 0) > 0
      if (hasUnappliedWorktree || hasUnappliedArtifacts || (a.lineage?.role === 'reviewer' && a.requiresAttention)) {
        readyWorkers.push(a)
      }
    } else if (!isSupervised && a.requiresAttention && a.status === 'idle' && a.pending.length === 0) {
      doneConversations.push(a)
    }
  }
  problems.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  readyWorkers.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  doneConversations.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  return { decisions, problems, readyWorkers, doneConversations }
}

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
