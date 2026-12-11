// Mobile orchestration store & RPC actions: lightweight `@model` direct
// dispatch, worker follow-up, stop, diff/artifacts preview, selective
// apply/copy, cleanup, read/delete Shared Notes, and collaboration resume.

import { create } from 'zustand'
import {
  type AttentionDecision,
  globalAttentionCount,
  globalAttentionSummary,
  type GlobalAttentionSummary,
} from '@aries/core/attention'
import { type DirectModelTarget, inferMentionIsolation } from '@aries/core/mentions'
import { type Agent, agentOf, type BoardItem, boardItemOf, boardOf, type WorkerArtifact } from '@aries/core/model'
import { type DiffFile, diffFileOf } from '@/features/changes/diff'
import { setDraft, useChat } from '@/features/chat/store'
import { session } from '@/lib/app'
import { t, tf } from '@/lib/i18n'
import { notify } from '@/lib/notice'
import {
  type BoardItemReadPayload,
  type BubbledPendingEntry,
  cachedAttentionCount,
  cachedBubbledPending,
  cachedDeliveryCandidates,
  cachedSupervisedIndex,
  cachedSupervisedWorkers,
  cachedWorkspaceAgents,
  conciseReplyExcerpt,
  type ContextAttachment,
  type ContextMode,
  type ConversationSquadSummary,
  defaultOtherProvider,
  type DelegateTargetChoice,
  type DeliveryEntry,
  type DeliveryStatus,
  formatBytes,
  formatOrchStats,
  indexSupervisedWorkers,
  matchDeliveredWorker,
  parseDeliveryHeadline,
  parseDeliveryMessage,
  type ParsedDelivery,
  planWorkerSpawns,
  resolveSelectiveApplyPaths,
  resolveWorkerPrimaryAction,
  type RouteSpec,
  type RouteStrategy,
  rowStatusFromWorkers,
  sortWorkersForDisplay,
  summarizeConversationSquad,
  summarizeSquadFromWorkers,
  type WorkerArtifactPreview,
  type WorkerArtifactsPayload,
  type WorkerContextSpec,
  type WorkerDiffPayload,
  workerHasUnappliedArtifacts,
  workerHasUnappliedDiff,
  type WorkerPrimaryAction,
  type WorkerSubtreeIndex,
} from './helpers'

export {
  type AttentionDecision,
  type BoardItemReadPayload,
  type BubbledPendingEntry,
  cachedAttentionCount,
  cachedBubbledPending,
  cachedDeliveryCandidates,
  cachedSupervisedIndex,
  cachedSupervisedWorkers,
  cachedWorkspaceAgents,
  conciseReplyExcerpt,
  type ContextAttachment,
  type ContextMode,
  type ConversationSquadSummary,
  defaultOtherProvider,
  type DelegateTargetChoice,
  type DeliveryEntry,
  type DeliveryStatus,
  formatBytes,
  formatOrchStats,
  globalAttentionCount,
  globalAttentionSummary,
  type GlobalAttentionSummary,
  indexSupervisedWorkers,
  matchDeliveredWorker,
  parseDeliveryHeadline,
  parseDeliveryMessage,
  type ParsedDelivery,
  planWorkerSpawns,
  resolveSelectiveApplyPaths,
  resolveWorkerPrimaryAction,
  type RouteSpec,
  type RouteStrategy,
  rowStatusFromWorkers,
  sortWorkersForDisplay,
  summarizeConversationSquad,
  summarizeSquadFromWorkers,
  type WorkerArtifactPreview,
  type WorkerArtifactsPayload,
  type WorkerContextSpec,
  type WorkerDiffPayload,
  workerHasUnappliedArtifacts,
  workerHasUnappliedDiff,
  type WorkerPrimaryAction,
  type WorkerSubtreeIndex,
}

export interface BoardPreviewState {
  boardId: string
  item: BoardItem
}

interface MobileOrchState {
  boardPreview: BoardPreviewState | null
}

export const useMobileOrch = create<MobileOrchState>(() => ({
  boardPreview: null,
}))

const failed = (what: string) => (error: unknown) => notify(`${what}: ${(error as Error).message}`, 'error')

export function closeBoardPreview(): void {
  useMobileOrch.setState({ boardPreview: null })
}

export interface MentionDispatchResult {
  created: Agent[]
  failedTargets: DirectModelTarget[]
}

/** Zero-modal direct dispatch for leading `@provider` / `@provider:model` mentions in the mobile composer. */
export async function dispatchMentionedModels(
  parent: Agent,
  targets: readonly DirectModelTarget[],
  prompt: string,
): Promise<MentionDispatchResult> {
  const s = session()
  const trimmed = prompt.trim()
  if (!s || !trimmed || targets.length === 0) return { created: [], failedTargets: [...targets] }
  const providers = s.store.getState().providers
  const isolation = inferMentionIsolation(trimmed)
  const resolvedTargets: DelegateTargetChoice[] = targets.map((target) => {
    const p = providers.find((x) => x.id === target.provider)
    const defModel = p?.models.find((m) => m.isDefault)?.id ?? p?.models[0]?.id
    return { provider: target.provider, model: target.model || defModel }
  })

  const requests = planWorkerSpawns({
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
    requests.map((body) => s.client.request('agent.worker.spawn.request', body, 60_000)),
  )
  const created: Agent[] = []
  const failedTargets: DirectModelTarget[] = []
  let firstError: unknown = null
  for (let i = 0; i < results.length; i++) {
    const res = results[i]
    if (res.status === 'fulfilled') {
      const worker = agentOf(res.value.agent)
      if (worker) {
        s.upsertAgent(worker)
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

/** Sends a follow-up message directly to a supervised worker (`agent.worker.send.request`). */
export async function sendToWorker(workerId: string, text: string): Promise<boolean> {
  const s = session()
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

/** Stops a running supervised worker (`agent.worker.cancel.request`). */
export async function stopWorker(workerId: string): Promise<boolean> {
  const s = session()
  if (!s) return false
  try {
    await s.client.request('agent.worker.cancel.request', { workerId })
    return true
  } catch (error) {
    failed(t('Could not stop'))(error)
    return false
  }
}

const applyingWorkers = new Set<string>()

/** Applies a worktree worker's diff OR copies an isolated-dir worker's files into its parent workspace. */
export async function applyWorkerChanges(
  worker: Agent,
  opts: { removeWorktree?: boolean; paths?: string[]; overwrite?: boolean } = {},
): Promise<{ ok: boolean; error?: string }> {
  const s = session()
  if (!s || applyingWorkers.has(worker.id)) return { ok: false }
  applyingWorkers.add(worker.id)
  try {
    const payload = await s.client.request(
      'agent.worker.apply.request',
      {
        workerId: worker.id,
        removeWorktree: opts.removeWorktree ?? false,
        ...(opts.paths && opts.paths.length > 0 ? { paths: opts.paths } : {}),
        ...(opts.overwrite ? { overwrite: true } : {}),
      },
      90_000,
    )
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
    const message = (error as Error).message
    failed(t('Could not apply worker changes'))(error)
    return { ok: false, error: message }
  } finally {
    applyingWorkers.delete(worker.id)
  }
}

/** Safely cleans up a worker's worktree/run-dir and archives the worker (`agent.worker.cleanup.request`). */
export async function cleanupWorker(workerId: string, force = false): Promise<boolean> {
  const s = session()
  if (!s) return false
  try {
    await s.client.request('agent.worker.cleanup.request', { workerId, force }, 60_000)
    notify(t('Worker archived'))
    return true
  } catch (error) {
    failed(t('Could not clean up worker'))(error)
    return false
  }
}

const dismissingAgents = new Set<string>()
const resumingAgents = new Set<string>()

async function dismissProblemOne(agentId: string, silent: boolean): Promise<{ ok: boolean; error?: unknown }> {
  const s = session()
  if (!s || dismissingAgents.has(agentId) || resumingAgents.has(agentId)) return { ok: false }
  dismissingAgents.add(agentId)
  try {
    const payload = await s.client.request('clear_agent_attention', {
      agentId,
      dismissCollaboration: true,
    })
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

/** Dismisses a problem notification (failed, interrupted, paused, or circuit-broken) without waking the agent. */
export async function dismissProblem(agentId: string): Promise<boolean> {
  return (await dismissProblemOne(agentId, false)).ok
}

/** Dismisses all listed problem notifications without triggering agent wakeups. */
export async function dismissAllProblems(agentIds: string[]): Promise<number> {
  const unique = [...new Set(agentIds)]
  if (unique.length === 0) return 0
  const results = await Promise.all(unique.map((id) => dismissProblemOne(id, true)))
  const cleared = results.filter((r) => r.ok).length
  const firstError = results.find((r) => !r.ok && r.error !== undefined)?.error
  if (firstError !== undefined) {
    failed(t('Could not clear notification'))(firstError)
  } else if (cleared > 0) {
    notify(t('Notifications cleared'))
  }
  return cleared
}

/** Resumes paused collaboration or clears a tripped circuit breaker (`agent.inbox.resume.request`). */
export async function resumeCollaboration(agentId: string): Promise<boolean> {
  const s = session()
  if (!s || resumingAgents.has(agentId) || dismissingAgents.has(agentId)) return false
  resumingAgents.add(agentId)
  try {
    await s.client.request('agent.inbox.resume.request', { agentId })
    notify(t('Collaboration resumed'))
    return true
  } catch (error) {
    failed(t('Could not resume collaboration'))(error)
    return false
  } finally {
    resumingAgents.delete(agentId)
  }
}

/** Fetches the full file-level unified diff for a git worktree worker (`agent.worker.diff.request`). */
export async function fetchWorkerDiff(workerId: string): Promise<WorkerDiffPayload> {
  const s = session()
  if (!s) throw new Error(t('Not connected'))
  const payload = await s.client.request('agent.worker.diff.request', { workerId }, 60_000)
  const files: DiffFile[] = (Array.isArray(payload.files) ? payload.files : [])
    .map(diffFileOf)
    .filter((f): f is DiffFile => !!f)
  return {
    workerId: typeof payload.workerId === 'string' ? payload.workerId : workerId,
    fromDirty: payload.fromDirty === true,
    files,
    truncated: payload.truncated === true,
    totalFiles: typeof payload.totalFiles === 'number' ? payload.totalFiles : files.length,
    additions: typeof payload.additions === 'number' ? payload.additions : files.reduce((n, f) => n + f.additions, 0),
    deletions: typeof payload.deletions === 'number' ? payload.deletions : files.reduce((n, f) => n + f.deletions, 0),
  }
}

/** Fetches produced artifacts (and optional file preview) for an `isolated-dir` worker. */
export async function fetchWorkerArtifacts(workerId: string, path?: string): Promise<WorkerArtifactsPayload> {
  const s = session()
  if (!s) throw new Error(t('Not connected'))
  const payload = await s.client.request(
    'agent.worker.artifacts.request',
    { workerId, ...(path ? { path } : {}) },
    30_000,
  )
  const rawArtifacts = Array.isArray(payload.artifacts) ? payload.artifacts : []
  const artifacts: WorkerArtifact[] = rawArtifacts
    .map((entry): WorkerArtifact | null => {
      if (!entry || typeof entry !== 'object') return null
      const e = entry as Record<string, unknown>
      if (typeof e.relativePath !== 'string' || !e.relativePath) return null
      return {
        relativePath: e.relativePath,
        sizeBytes: typeof e.sizeBytes === 'number' ? e.sizeBytes : 0,
        modifiedAt: typeof e.modifiedAt === 'string' ? e.modifiedAt : '',
      }
    })
    .filter((a): a is WorkerArtifact => !!a)

  let file: WorkerArtifactPreview | undefined
  if (payload.file && typeof payload.file === 'object') {
    const f = payload.file as Record<string, unknown>
    if (typeof f.relativePath === 'string') {
      file = {
        relativePath: f.relativePath,
        absolutePath: typeof f.absolutePath === 'string' ? f.absolutePath : '',
        content: typeof f.content === 'string' ? f.content : '',
        truncated: f.truncated === true,
        isBinary: f.isBinary === true,
        sizeBytes: typeof f.sizeBytes === 'number' ? f.sizeBytes : 0,
      }
    }
  }
  return {
    workerId: typeof payload.workerId === 'string' ? payload.workerId : workerId,
    runDir: typeof payload.runDir === 'string' ? payload.runDir : '',
    workspaceDir: typeof payload.workspaceDir === 'string' ? payload.workspaceDir : '',
    artifacts,
    file,
  }
}

/** Reads a Shared Collaboration Board item (`agent.board.read.request`). */
export async function readBoardItem(boardId: string, itemId: string): Promise<BoardItemReadPayload> {
  const s = session()
  if (!s) throw new Error(t('Not connected'))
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

/** Deletes a single Shared Note and its backing file on disk. */
export async function deleteBoardItem(boardId: string, itemId: string): Promise<boolean> {
  const s = session()
  if (!s) {
    notify(t('Not connected'), 'error')
    return false
  }
  try {
    const payload = await s.client.request('agent.board.delete.request', { boardId, itemId }, 30_000)
    const board = boardOf(payload.board)
    if (board) s.upsertBoard(board)
    const cur = useMobileOrch.getState().boardPreview
    if (cur?.boardId === boardId && cur.item.id === itemId) {
      closeBoardPreview()
    }
    notify(t('Removed from shared notes'))
    return true
  } catch (error) {
    failed(t('Could not remove shared note'))(error)
    return false
  }
}

/** Clears every Shared Note on `boardId`. */
export async function clearBoard(boardId: string): Promise<boolean> {
  const s = session()
  if (!s) {
    notify(t('Not connected'), 'error')
    return false
  }
  try {
    const payload = await s.client.request('agent.board.delete.request', { boardId, clearAll: true }, 30_000)
    const board = boardOf(payload.board)
    if (board) s.upsertBoard(board)
    if (useMobileOrch.getState().boardPreview?.boardId === boardId) {
      closeBoardPreview()
    }
    notify(t('Cleared shared notes'))
    return true
  } catch (error) {
    failed(t('Could not clear shared notes'))(error)
    return false
  }
}

/** Returns the latest non-empty assistant reply text for `agentId` from the loaded timeline. */
export function lastAssistantReply(agentId: string): string {
  const items = session()?.store.getState().timelines[agentId]?.items ?? []
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === 'assistant' && it.text.trim()) return it.text.trim()
  }
  return ''
}

/** Feeds a worker's reply into the parent conversation's composer draft so the user can review & send. */
export function sendWorkerReplyToMain(parentId: string, worker: Agent, reply: string): boolean {
  const clean = reply.trim()
  if (!clean) {
    notify(t('No reply from this worker yet'))
    return false
  }
  const providers = session()?.store.getState().providers ?? []
  const pLabel = providers.find((p) => p.id === worker.provider)?.label ?? worker.provider
  const header = tf('From worker: {}', `${worker.lineage?.label || worker.title} (${worker.model || pLabel})`)
  const existing = useChat.getState().drafts[parentId] ?? ''
  const quoted = `${header}\n\n${clean}`
  setDraft(parentId, existing.trim() ? `${quoted}\n\n${existing}` : quoted)
  notify(t('Added to main composer'))
  return true
}
