import { useCallback, useMemo, useRef } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { isCollaborationPaused } from '@aries/core/attention'
import type { Subagent } from '@aries/core/conversation'
import { type Agent, isRunning, type Permission, questionsOf, supervisedWorkersOf } from '@aries/core/model'
import type { SubagentDockModel } from '@aries/core/subagents'
import { activeTodos, type Item, type TodoLine } from '@aries/core/timeline'
import {
  extractLastTurnEvidence,
  projectConversationSubagents,
  sameTurnSubagentEvidence,
  type SubagentDockPhase,
  type TurnSubagentEvidence,
} from '@aries/core/turnSubagents'
import { useApp } from '@/store/app'
import { useSettings } from '@/store/settings'
import { useConversation } from '../store'

const NO_SUBS: Subagent[] = []
const EMPTY_EVIDENCE: TurnSubagentEvidence = {
  start: 0,
  body: 0,
  end: 0,
  turnKey: 'empty',
  deliveries: [],
  orchToolIndices: [],
  nativeToolIndices: [],
  workerObservations: [],
  nativeObservations: [],
  hasRunningTool: false,
  hasAny: false,
}

export interface InlineWorkerApproval {
  worker: Agent
  permission: Permission
}

export interface CommandDockModel {
  dock: SubagentDockModel
  phase: SubagentDockPhase
  suppressLastTurnSettled: boolean
  activeChildKeys: ReadonlySet<string>
  liveDockChildKeys: ReadonlySet<string>
  lastTurnChildKeys: ReadonlySet<string>
  waveKey: string
  todos: TodoLine[] | null
  inlineWorkerApproval: InlineWorkerApproval | null
  paused: boolean
  pendingInbox: number
  showPendingInbox: boolean
  visible: boolean
}

function canInlineWorkerApproval(permission: Permission): boolean {
  if (permission.kind === 'question' || permission.kind === 'url') return false
  if (questionsOf(permission.input)) return false
  if (permission.warning) return false
  if (permission.actions.length > 2) return false
  if (typeof permission.input?.plan === 'string' && permission.input.plan.trim()) return false
  if (permission.detailType === 'edit' || permission.detailType === 'write') return false
  return true
}

function humanTurnStartAtOf(items: readonly Item[] | undefined, start: number): string | undefined {
  const lead = items?.[start]
  if (lead?.kind === 'user' && lead.source !== 'orchestration' && lead.source !== 'peer' && lead.source !== 'limit') {
    return lead.at
  }
  return undefined
}

export function useCommandDockModel(agent: Agent, dockedWorkerId?: string): CommandDockModel {
  const workers = useApp(useShallow((s) => supervisedWorkersOf(s.agents, agent.id)))
  const subs = useConversation((s) => s.subagents[agent.id] ?? NO_SUBS)
  const sortOrder = useSettings((s) => s.subtaskSortOrder)

  const todoCache = useRef<{ items: unknown; earlier: unknown; result: TodoLine[] | null }>({
    items: undefined,
    earlier: undefined,
    result: null,
  })
  const selectTodos = useCallback(
    (s: ReturnType<typeof useApp.getState>) => {
      const tl = s.timelines[agent.id]
      const items = tl?.items
      const earlier = tl?.earlier
      if (items === todoCache.current.items && earlier === todoCache.current.earlier) {
        return todoCache.current.result
      }
      const result = activeTodos(items, earlier)
      todoCache.current = { items, earlier, result }
      return result
    },
    [agent.id],
  )
  const todos = useApp(selectTodos)

  const evidenceCache = useRef<{
    items: readonly Item[] | undefined
    result: { evidence: TurnSubagentEvidence; humanTurnStartAt?: string }
  }>({
    items: undefined,
    result: { evidence: EMPTY_EVIDENCE, humanTurnStartAt: undefined },
  })
  const selectLastTurnEvidence = useCallback(
    (s: ReturnType<typeof useApp.getState>) => {
      const items = s.timelines[agent.id]?.items
      if (items === evidenceCache.current.items) return evidenceCache.current.result
      const evidence = items?.length ? extractLastTurnEvidence(items) : EMPTY_EVIDENCE
      const humanTurnStartAt = humanTurnStartAtOf(items, evidence.start)
      const prev = evidenceCache.current.result
      if (sameTurnSubagentEvidence(prev.evidence, evidence) && prev.humanTurnStartAt === humanTurnStartAt) {
        evidenceCache.current.items = items
        return prev
      }
      const next = { evidence, humanTurnStartAt }
      evidenceCache.current = { items, result: next }
      return next
    },
    [agent.id],
  )
  const { evidence: lastTurnEvidence, humanTurnStartAt } = useApp(selectLastTurnEvidence)

  const running = isRunning(agent)

  const plan = useMemo(
    () =>
      projectConversationSubagents(agent.id, agent, workers, subs, lastTurnEvidence, {
        sortOrder,
        running,
        humanTurnStartAt,
      }),
    [agent, workers, subs, lastTurnEvidence, sortOrder, running, humanTurnStartAt],
  )

  const { dock } = plan

  const inlineWorkerApproval = useMemo<InlineWorkerApproval | null>(() => {
    if (agent.pending.length > 0) return null
    for (const c of dock.active) {
      if (c.kind !== 'worker') continue
      if (dockedWorkerId && c.worker.id === dockedWorkerId) continue
      const p = c.worker.pending[0]
      if (!p) continue
      if (!canInlineWorkerApproval(p)) return null
      return { worker: c.worker, permission: p }
    }
    return null
  }, [agent.pending.length, dock.active, dockedWorkerId])

  const paused = isCollaborationPaused(agent)
  const pendingInbox = agent.pendingInboxCount ?? 0
  const activeNotifyingWorkers = workers.filter((w) => isRunning(w) && w.lineage?.notifyParent).length
  const showPendingInbox =
    pendingInbox > 0 && activeNotifyingWorkers === 0 && !running && !paused && !dock.waitingOnWorkers

  const visible = !!todos || paused || showPendingInbox

  return {
    dock,
    phase: plan.phase,
    suppressLastTurnSettled: plan.suppressLastTurnSettled,
    activeChildKeys: plan.activeChildKeys,
    liveDockChildKeys: plan.liveDockChildKeys,
    lastTurnChildKeys: plan.lastTurnChildKeys,
    waveKey: plan.waveKey,
    todos,
    inlineWorkerApproval,
    paused,
    pendingInbox,
    showPendingInbox,
    visible,
  }
}
