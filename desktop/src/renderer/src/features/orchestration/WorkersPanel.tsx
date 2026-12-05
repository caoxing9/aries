// Right-hand Explorer panel displaying supervised child conversations (delegated
// workers, cross-model reviews, `/btw` side chats) side-by-side beside the main
// conversation, with a compact sibling-worker switcher strip carrying live Spark
// + elapsed time indicators.

import { ChevronLeft, ChevronRight, Columns2, Users } from 'lucide-react'
import { useEffect, useMemo, useRef } from 'react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { t, useZh } from '@/i18n'
import {
  type Agent,
  groupWorkersByPhase,
  isRunning,
  supervisedWorkersOf,
  workerOutcome,
  type Workspace,
} from '@aries/core/model'
import { conversationTitle } from '@aries/core/sidebar'
import { registerPanel } from '@/lib/registry'
import { cn } from '@/lib/utils'
import { openAgentId, useApp } from '@/store/app'
import { Mark } from '../composer/marks'
import { Spark } from '../shell/StatusMark'
import { StatusDot } from '../StatusDot'
import { useElapsed, workerActivitySummary } from './activity'
import { openWorkersCompare, openWorkerView, useOrchestration, WORKERS_PANEL_ID } from './store'
import { WorkerView } from './WorkerView'

function WorkersTabLabel() {
  useZh()
  const openWorker = useOrchestration((s) => s.openWorker)
  const worker = useApp((s) => (openWorker ? s.agents[openWorker.workerId] : undefined))
  if (!worker || worker.archived) return <>{t('Subtask')}</>
  const activeRun = isRunning(worker) && worker.pending.length === 0
  return (
    <span className="inline-flex max-w-44 items-center gap-1.5 truncate">
      {activeRun && <Spark size={11} />}
      <span className="truncate">{worker.lineage?.label || conversationTitle(worker)}</span>
    </span>
  )
}

/** Mounted only while hovering a sibling tab so token deltas never re-render the tab strip. */
function SiblingTooltipText({ worker, activeRun, elapsed }: { worker: Agent; activeRun: boolean; elapsed: string }) {
  const activity = useApp((s) => workerActivitySummary(worker, s.timelines[worker.id]?.items))
  return (
    <>
      {activity}
      {activeRun && elapsed ? ` · ${elapsed}` : ''}
    </>
  )
}

function SiblingTab({ parentId, worker: w, active }: { parentId: string; worker: Agent; active: boolean }) {
  const tabRef = useRef<HTMLButtonElement>(null)
  const running = isRunning(w)
  const waiting = w.pending.length > 0
  const activeRun = running && !waiting
  const elapsed = useElapsed(activeRun, w.lastUserMessageAt || w.createdAt)
  const label = w.lineage?.label || conversationTitle(w)
  const outcome = workerOutcome(w)
  const dot =
    waiting || outcome === 'interrupted' ? 'needs-you' : running ? 'running' : outcome === 'failed' ? 'failed' : 'done'

  useEffect(() => {
    if (active) {
      tabRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' })
    }
  }, [active])

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          ref={tabRef}
          type="button"
          onClick={() => openWorkerView(parentId, w.id)}
          className={cn(
            'flex h-[26px] shrink-0 items-center gap-1.5 rounded-md border px-2 text-[11.5px] transition-colors',
            active
              ? 'border-primary/40 bg-primary/10 font-medium text-foreground'
              : activeRun
                ? 'border-primary/25 bg-primary/5 text-foreground hover:bg-primary/10'
                : 'border-transparent bg-muted/50 text-muted-foreground hover:bg-accent hover:text-foreground',
          )}
        >
          {activeRun ? <Spark size={11} /> : <StatusDot status={dot} />}
          <Mark provider={w.provider} size={13} />
          <span className={cn('max-w-44 truncate', activeRun && !active && 'shimmer-text')}>{label}</span>
          {activeRun && elapsed && (
            <span className="font-mono text-[10.5px] tabular-nums text-primary/80">{elapsed}</span>
          )}
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={6} className="max-w-[240px] text-[11.5px]">
        <SiblingTooltipText worker={w} activeRun={activeRun} elapsed={elapsed} />
      </TooltipContent>
    </Tooltip>
  )
}

function WorkersPanel({ workspace }: { workspace: Workspace }) {
  useZh()
  const agents = useApp((s) => s.agents)
  const openWorker = useOrchestration((s) => s.openWorker)
  const activeAgentId = openAgentId()
  // Only bind `openWorker` when its parent belongs to this workspace so cross-workspace drafts don't leak workers.
  const openMatchesWorkspace =
    !!openWorker && agents[openWorker.parentId]?.workspaceId === workspace.id && !agents[openWorker.parentId]?.archived
  const parentId = openMatchesWorkspace
    ? openWorker.parentId
    : activeAgentId && agents[activeAgentId]?.workspaceId === workspace.id && !agents[activeAgentId]?.archived
      ? activeAgentId
      : undefined

  const allSiblings = useMemo(() => (parentId ? supervisedWorkersOf(agents, parentId) : []), [agents, parentId])
  const workerId =
    openMatchesWorkspace && openWorker && agents[openWorker.workerId] && !agents[openWorker.workerId].archived
      ? openWorker.workerId
      : allSiblings[0]?.id

  // Scope sibling switcher strip to the active worker's wave/phase (plus any currently live workers)
  // so long multi-PR conversations never cram historical tabs from unrelated waves into a tiny strip.
  const siblings = useMemo(() => {
    if (!workerId || allSiblings.length <= 1) return allSiblings
    const phases = groupWorkersByPhase(allSiblings)
    const activePhase = phases.find((p) => p.workers.some((w) => w.id === workerId))
    if (!activePhase?.wakeGroupId && allSiblings.length <= 4) return allSiblings
    const scoped = new Map<string, Agent>()
    for (const w of activePhase?.workers ?? []) scoped.set(w.id, w)
    for (const w of allSiblings) {
      if (isRunning(w) || w.pending.length > 0) scoped.set(w.id, w)
    }
    return [...scoped.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }, [allSiblings, workerId])

  // Keyboard quick-switch across sibling workers in the active wave (`Alt+[` / `Alt+]`).
  useEffect(() => {
    if (!parentId || !workerId || siblings.length <= 1) return
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.metaKey || e.ctrlKey) return
      if (e.key !== '[' && e.key !== ']') return
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
      const idx = siblings.findIndex((w) => w.id === workerId)
      if (idx < 0) return
      e.preventDefault()
      const nextIdx = e.key === '[' ? (idx - 1 + siblings.length) % siblings.length : (idx + 1) % siblings.length
      openWorkerView(parentId, siblings[nextIdx].id)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [parentId, workerId, siblings])

  if (!parentId || !workerId) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-6 text-center text-muted-foreground">
        <Users className="size-6 opacity-45" />
        <p className="text-[13px]">{t('Worker no longer exists')}</p>
      </div>
    )
  }

  const activeIdx = siblings.findIndex((w) => w.id === workerId)
  const stepSibling = (delta: number) => {
    if (siblings.length <= 1 || activeIdx < 0) return
    const next = siblings[(activeIdx + delta + siblings.length) % siblings.length]
    if (next) openWorkerView(parentId, next.id)
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="workers-panel">
      {/* Compact sibling switcher when the parent conversation has multiple subtasks */}
      {siblings.length > 1 && (
        <div className="flex shrink-0 items-center gap-1.5 border-b px-2 py-1.5">
          <div className="flex shrink-0 items-center gap-0.5 border-r border-border/50 pr-1.5">
            <button
              type="button"
              onClick={() => stepSibling(-1)}
              title={`${t('Previous subtask')} (⌥[)`}
              aria-label={t('Previous subtask')}
              className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <ChevronLeft className="size-3.5" />
            </button>
            <button
              type="button"
              onClick={() => stepSibling(1)}
              title={`${t('Next subtask')} (⌥])`}
              aria-label={t('Next subtask')}
              className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <ChevronRight className="size-3.5" />
            </button>
          </div>
          <div className="flex min-w-0 flex-1 scroll-px-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {siblings.map((w) => (
              <SiblingTab key={w.id} parentId={parentId} worker={w} active={w.id === workerId} />
            ))}
          </div>
          <div className="flex shrink-0 items-center border-l border-border/50 pl-1.5">
            <button
              type="button"
              onClick={() => openWorkersCompare(parentId)}
              title={t('Compare workers')}
              aria-label={t('Compare')}
              data-testid="workers-panel-compare-btn"
              className="flex h-[26px] shrink-0 items-center gap-1 rounded-md border border-border bg-background px-2 text-[11.5px] font-medium text-foreground transition-colors hover:bg-accent"
            >
              <Columns2 className="size-3 text-primary" />
              <span>{t('Compare')}</span>
            </button>
          </div>
        </div>
      )}
      <WorkerView key={workerId} parentId={parentId} workerId={workerId} embedded />
    </div>
  )
}

registerPanel({
  id: WORKERS_PANEL_ID,
  label: 'Subtask',
  icon: <Users />,
  placement: 'right',
  order: 5,
  ephemeral: true,
  tabLabel: WorkersTabLabel,
  component: WorkersPanel,
})
