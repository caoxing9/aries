import { useCallback, useMemo, useRef } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { isCollaborationPaused } from '@aries/core/attention'
import type { Subagent } from '@aries/core/conversation'
import { type Agent, isRunning, type Permission, questionsOf, supervisedWorkersOf } from '@aries/core/model'
import type { SubagentDockModel } from '@aries/core/subagents'
import { activeTodos, type TodoLine } from '@aries/core/timeline'
import { hydrateLiveSubagentDock, type SubagentDockPhase } from '@aries/core/turnSubagents'
import { useApp } from '@/store/app'
import { useSettings } from '@/store/settings'
import { useConversation } from '../store'

const NO_SUBS: Subagent[] = []

export interface InlineWorkerApproval {
  worker: Agent
  permission: Permission
}

export interface CommandDockModel {
  dock: SubagentDockModel
  phase: SubagentDockPhase
  suppressLastTurnSettled: boolean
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

export function useCommandDockModel(agent: Agent, dockedWorkerId?: string): CommandDockModel {
  const workers = useApp(useShallow((s) => supervisedWorkersOf(s.agents, agent.id)))
  const subs = useConversation((s) => s.subagents[agent.id] ?? NO_SUBS)
  const sortOrder = useSettings((s) => s.subtaskSortOrder)
  const turnSubagents = useApp((s) => s.timelines[agent.id]?.turnSubagents)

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

  const live = turnSubagents?.live
  const dock = useMemo(
    () => hydrateLiveSubagentDock(live, agent.id, agent.provider, workers, subs, sortOrder),
    [live, agent.id, agent.provider, workers, subs, sortOrder],
  )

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

  const running = isRunning(agent)
  const paused = isCollaborationPaused(agent)
  const pendingInbox = agent.pendingInboxCount ?? 0
  const activeNotifyingWorkers = workers.filter((w) => isRunning(w) && w.lineage?.notifyParent).length
  const showPendingInbox =
    pendingInbox > 0 && activeNotifyingWorkers === 0 && !running && !paused && !dock.waitingOnWorkers

  const visible = !!todos || paused || showPendingInbox

  return {
    dock,
    phase: live?.phase ?? 'hidden',
    suppressLastTurnSettled: live?.suppressLastTurnSettled ?? false,
    waveKey: live?.waveKey ?? `${agent.id}:empty:idle`,
    todos,
    inlineWorkerApproval,
    paused,
    pendingInbox,
    showPendingInbox,
    visible,
  }
}
