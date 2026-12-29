import { create } from 'zustand'
import type { Agent, BoardItem } from '@aries/core/model'
import {
  type ApplyWorkerChangesOptions,
  type ApplyWorkerChangesResult,
  createOrchestrationActions,
} from '@aries/core/orchestration'
import { setDraft, useChat } from '@/features/chat/store'
import { session } from '@/lib/app'
import { t, tf } from '@/lib/i18n'
import { notify } from '@/lib/notice'

export { globalAttentionSummary } from '@aries/core/attention'
export {
  type BoardItemReadPayload,
  type MentionDispatchResult,
  resolveSelectiveApplyPaths,
  type WorkerArtifactPreview,
  type WorkerArtifactsPayload,
  type WorkerDiffPayload,
} from '@aries/core/orchestration'
export {
  cachedAttentionCount,
  cachedBubbledPending,
  cachedStableAttentionSummary,
  cachedSupervisedIndex,
  cachedSupervisedWorkers,
  cachedWorkspaceAgents,
  formatOrchStats,
  indexSupervisedWorkers,
  resolveWorkerPrimaryAction,
  rowStatusFromWorkers,
  summarizeSquadFromWorkers,
} from '@aries/core/orchestrationSelectors'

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

export function closeBoardPreview(): void {
  useMobileOrch.setState({ boardPreview: null })
}

const actions = createOrchestrationActions({
  getSession: () => session(),
  notify,
  onBoardItemDeleted: (boardId, itemId) => {
    const cur = useMobileOrch.getState().boardPreview
    if (cur?.boardId === boardId && cur.item.id === itemId) closeBoardPreview()
  },
  onBoardCleared: (boardId) => {
    if (useMobileOrch.getState().boardPreview?.boardId === boardId) closeBoardPreview()
  },
})

export const {
  dispatchMentionedModels,
  sendToWorker,
  stopWorker,
  cleanupWorker,
  dismissProblem,
  dismissAllProblems,
  resumeCollaboration,
  fetchWorkerDiff,
  fetchWorkerArtifacts,
  readBoardItem,
  deleteBoardItem,
  clearBoard,
  lastAssistantReply,
} = actions

export function applyWorkerChanges(
  worker: Agent,
  opts: ApplyWorkerChangesOptions = {},
): Promise<ApplyWorkerChangesResult> {
  return actions.applyWorkerChanges(worker, { ...opts, removeWorktree: opts.removeWorktree ?? false })
}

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
