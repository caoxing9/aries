import {
  AlertTriangle,
  ArrowDown,
  Check,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  CircleDot,
  Clock,
  Columns2,
  Copy,
  ListTodo,
  LoaderCircle,
  Play,
  Square,
  SquareTerminal,
  Users,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { t, tf, useZh } from '@/i18n'
import { isCollaborationPaused, MAX_CONSECUTIVE_WORKER_FAILURES } from '@aries/core/attention'
import {
  type Agent,
  isBusyOrWaiting,
  isRunning,
  isWaitingOnWorkers,
  isWorkerActionableForApply,
  supervisedWorkersOf,
  workerOutcome,
} from '@aries/core/model'
import {
  childDistinctBadge,
  childDotStatus,
  childKey,
  childOrigin,
  isChildRunning,
  isChildWaiting,
  nativeOrigin,
  nativeSubagentSubtitle,
  selectInlineTrayChildren,
  summarizeUnifiedChildren,
  type UnifiedChild,
  workerOrigin,
} from '@aries/core/subagents'
import { activeTodos, type TodoLine } from '@aries/core/timeline'
import { cn } from '@/lib/utils'
import { stopAgent, useApp } from '@/store/app'
import { useSettings } from '@/store/settings'
import { type BackgroundItem, backgroundWork, type Subagent, type WorkPiece } from '@aries/core/conversation'
import { runTime } from '@aries/core/text'
import { formatModelDisplay } from '@aries/core/mentions'
import {
  applyWorkerChanges,
  dismissProblem,
  openChildView,
  openWorkersCompare,
  resumeCollaboration,
} from '../orchestration'
import {
  ChildDisplayTitle,
  ChildOriginBadge,
  ChildOriginMark,
  useFormattedChildName,
} from '../orchestration/ChildOrigin'
import { subscribeTick, useElapsed, workerActivitySummary } from '../orchestration/activity'
import { Spark } from '../shell/StatusMark'
import { StatusDot } from '../StatusDot'
import { closeElsewhere, stopBackground, useConversation } from './store'

const TODO_SHOWN = 3

type Part = 'todo' | 'children'

export function WorkTracks({ agent }: { agent: Agent }) {
  useZh()
  const managedWorkers = useApp(useShallow((s) => supervisedWorkersOf(s.agents, agent.id)))
  const todoCache = useRef<{
    items: unknown
    earlier: unknown
    result: TodoLine[] | null
  }>({ items: undefined, earlier: undefined, result: null })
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
  const subs = useConversation((s) => s.subagents[agent.id] ?? NO_SUBS)
  const sortOrder = useSettings((s) => s.subtaskSortOrder)
  const summary = useMemo(
    () => summarizeUnifiedChildren(agent.id, agent, managedWorkers, subs, sortOrder),
    [agent, managedWorkers, subs, sortOrder],
  )
  const [chosen, setChosen] = useState<Part | null | undefined>(undefined)
  const [allTodos, setAllTodos] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  useEffect(() => {
    setChosen(undefined)
    setAllTodos(false)
    setConfirmDiscard(false)
  }, [agent.id])
  const running = isBusyOrWaiting(agent)
  const display = useSettings((s) => s.orchestrationDisplay)
  const showCompleted = useSettings((s) => s.showCompletedSubtasks)
  const paused = isCollaborationPaused(agent)
  const pendingInbox = agent.pendingInboxCount ?? 0
  useEffect(() => {
    if (!paused || pendingInbox === 0) setConfirmDiscard(false)
  }, [paused, pendingInbox])

  const tray = useMemo(() => selectInlineTrayChildren(summary, showCompleted), [summary, showCompleted])
  const showChildrenTray = display === 'inline' && tray.visible

  const parts: Part[] = []
  if (todos) parts.push('todo')
  if (showChildrenTray) parts.push('children')
  if (!parts.length && !paused) return null

  const want = chosen ?? null
  const open = want && parts.includes(want) ? want : null
  const toggle = (part: Part) => setChosen(open === part ? null : part)

  const cNeeds = summary.waitingCount
  const cRunning = summary.runningCount
  const cReady = summary.actionableCount
  const settledCompleted = Math.max(0, summary.completedCount - cReady)
  const childStats = [
    ...(cNeeds > 0 ? [tf('{} needs you', cNeeds)] : []),
    ...(cRunning > 0 ? [tf('{} active', cRunning)] : []),
    ...(cRunning > 0 && pendingInbox > 0 ? [tf('{} finished', pendingInbox)] : []),
    ...(cReady > 0 ? [tf('{} ready', cReady)] : []),
    ...(showCompleted && summary.failedCount > 0 ? [tf('{} failed', summary.failedCount)] : []),
    ...(showCompleted && summary.interruptedCount > 0 ? [tf('{} interrupted', summary.interruptedCount)] : []),
    ...(showCompleted && settledCompleted > 0 && !(cRunning > 0 && pendingInbox > 0)
      ? [tf('{} done', settledCompleted)]
      : []),
  ].join(' · ')

  return (
    <div className="mb-2" data-testid="work-tracks">
      {paused && (
        <div
          className="mb-1 flex items-center gap-2 rounded-xl border border-(--dot-warning)/40 bg-(--warn)/8 px-3 py-1.5 text-[12px]"
          data-testid="collaboration-paused"
        >
          <AlertTriangle className="size-3.5 shrink-0 text-(--warn)" />
          <span className="min-w-0 flex-1 truncate text-foreground">
            {(agent.consecutiveWorkerFailures ?? 0) >= MAX_CONSECUTIVE_WORKER_FAILURES
              ? t('Worker circuit breaker paused automatic wakeups after repeated failures')
              : t('Worker collaboration paused after stop')}
          </span>
          {pendingInbox > 0 && (
            <span className="shrink-0 rounded-md bg-(--warn)/15 px-1.5 py-0.5 text-[11px] font-medium text-(--warn) tabular-nums">
              {tf('{} queued', pendingInbox)}
            </span>
          )}
          <Button
            size="sm"
            variant="secondary"
            className="h-6 px-2 text-[11.5px]"
            onClick={() => void resumeCollaboration(agent.id)}
          >
            <Play className="size-3" />
            {t('Resume')}
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
            title={pendingInbox > 0 ? t('Dismiss and discard queued results') : t('Dismiss')}
            aria-label={pendingInbox > 0 ? t('Dismiss and discard queued results') : t('Dismiss')}
            onClick={() => {
              if (pendingInbox > 0) setConfirmDiscard(true)
              else void dismissProblem(agent.id)
            }}
          >
            <X className="size-3" />
          </Button>
          <ConfirmDialog
            open={confirmDiscard}
            onOpenChange={setConfirmDiscard}
            title={t('Discard queued results?')}
            description={tf(
              pendingInbox === 1
                ? 'Discard {} queued worker result and clear this notice?'
                : 'Discard {} queued worker results and clear this notice?',
              pendingInbox,
            )}
            confirm={t('Discard')}
            cancel={t('Cancel')}
            destructive
            onConfirm={() => void dismissProblem(agent.id)}
          />
        </div>
      )}
      {parts.length > 0 && (
        <div className="flex h-7 min-w-0 items-center gap-1 px-1">
          {parts.includes('todo') && todos && (
            <TrackTab open={open === 'todo'} onClick={() => toggle('todo')} shrink>
              <ListTodo className="size-3.5 shrink-0 text-primary" />
              <span className="shrink-0 font-medium text-foreground/80">
                {tf('Tasks · {}/{} done', todos.filter((l) => l.done).length, todos.length)}
              </span>
              <span className="min-w-0 shrink truncate text-(--fg-faint)">
                {todos.find((l) => l.doing)?.doing ?? todos.find((l) => !l.done)?.text ?? ''}
              </span>
            </TrackTab>
          )}
          {parts.includes('children') && (
            <TrackTab
              open={open === 'children'}
              onClick={() => toggle('children')}
              shrink
              testId="work-tracks-workers-toggle"
            >
              {cRunning > 0 ? (
                <LoaderCircle className="size-3.5 shrink-0 animate-spin text-primary" />
              ) : (
                <Users className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <span className="shrink-0 font-medium text-foreground/80">
                {cRunning > 0 || cNeeds > 0 ? t('Live activity') : tf('Sub-agents · {}', tray.children.length)}
              </span>
              {childStats && (
                <span className={cn('min-w-0 shrink truncate', cRunning > 0 ? 'text-primary' : 'text-(--fg-faint)')}>
                  {childStats}
                </span>
              )}
            </TrackTab>
          )}
          {open === 'children' && managedWorkers.length >= 2 && (showCompleted || cReady > 0 || pendingInbox > 0) && (
            <button
              type="button"
              onClick={() => openWorkersCompare(agent.id)}
              className="ml-auto flex h-6 shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2 text-[11.5px] font-medium text-foreground hover:bg-accent"
            >
              <Columns2 className="size-3 text-primary" />
              <span>{t('Compare')}</span>
            </button>
          )}
        </div>
      )}
      {open && (
        <div className="scroll-thin mt-1 max-h-[320px] overflow-y-auto rounded-xl border bg-card p-1.5 shadow-sm">
          {open === 'todo' && todos && (
            <TodoRows lines={todos} running={running} all={allTodos} onToggle={() => setAllTodos(!allTodos)} />
          )}
          {open === 'children' && <UnifiedChildrenBoard parent={agent} childrenList={tray.children} />}
        </div>
      )}
    </div>
  )
}

function UnifiedChildrenBoard({ parent, childrenList }: { parent: Agent; childrenList: UnifiedChild[] }) {
  const providers = useApp((s) => s.providers)
  const nameFormat = useSettings((s) => s.subtaskNameFormat)
  return (
    <div className="flex flex-col gap-0.5" data-testid="workers-board">
      {childrenList.map((child) => {
        if (child.kind === 'native') {
          const sub = child.subagent
          const running = sub.status === 'running'
          const failed = sub.status === 'failed'
          const canceled = sub.status === 'canceled'
          const detail = nativeSubagentSubtitle(sub)
          const origin = nativeOrigin(sub)
          const badge = childDistinctBadge(child, parent.provider, nameFormat)
          return (
            <div
              key={childKey(child)}
              className="group/w flex min-h-[32px] w-full items-center gap-2 rounded-lg px-2.5 py-1 text-[12.5px] hover:bg-(--hl)"
            >
              <button
                type="button"
                onClick={() => openChildView({ kind: 'native', parentId: parent.id, id: sub.id })}
                className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none"
              >
                {running ? (
                  <LoaderCircle className="size-3.5 shrink-0 animate-spin text-primary" />
                ) : (
                  <StatusDot status={childDotStatus(child)} />
                )}
                <ChildOriginMark origin={origin} size={14} />
                <ChildDisplayTitle
                  child={child}
                  className={cn('font-medium', running ? 'light-sweep-text' : 'text-foreground')}
                />
                <ChildOriginBadge badge={badge} />
                {detail && (
                  <span className="hidden min-w-0 flex-1 truncate text-[11.5px] text-(--fg-faint) sm:inline">
                    {detail}
                  </span>
                )}
                {!running && (failed || canceled) && (
                  <span
                    className={cn('ml-auto shrink-0 text-[11px]', failed ? 'text-(--danger)' : 'text-(--fg-faint)')}
                  >
                    {failed ? t('Failed') : t('Stopped')}
                  </span>
                )}
              </button>
              {running && sub.stopToken && (
                <button
                  type="button"
                  title={t('Stop sub-agent')}
                  aria-label={t('Stop sub-agent')}
                  onClick={() => stopBackground(parent.id, sub.id, sub.stopToken!)}
                  className="flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-background hover:text-(--danger)"
                >
                  <Square className="size-3 fill-current" />
                </button>
              )}
            </div>
          )
        }

        const w = child.worker
        const running = isRunning(w)
        const waiting = w.pending.length > 0
        const outcome = workerOutcome(w)
        const dot = childDotStatus(child)
        const lineage = w.lineage
        const diff = lineage?.diffStat
        const isIsoDir = lineage?.isolation === 'isolated-dir'
        const actionable = isWorkerActionableForApply(w, parent)
        const canApply = lineage?.isolation === 'worktree' && actionable
        const canCopy = isIsoDir && actionable
        const origin = workerOrigin(w, parent.provider)
        const badge = childDistinctBadge(child, parent.provider, nameFormat)
        const settledTag =
          !running && !canApply && !canCopy
            ? outcome === 'failed'
              ? { label: t('Failed'), cls: 'text-(--danger)' }
              : outcome === 'interrupted'
                ? { label: t('Interrupted'), cls: 'text-(--warn)' }
                : outcome === 'canceled'
                  ? { label: t('Stopped'), cls: 'text-(--fg-faint)' }
                  : lineage?.appliedAt
                    ? { label: t('Applied'), cls: 'text-(--success)' }
                    : lineage?.settledReason === 'merged'
                      ? { label: t('Merged'), cls: 'text-(--fg-faint)' }
                      : null
            : null
        return (
          <div
            key={childKey(child)}
            className="group/w flex min-h-[32px] w-full items-center gap-2 rounded-lg px-2.5 py-1 text-[12.5px] hover:bg-(--hl)"
          >
            <button
              type="button"
              onClick={() => openChildView({ kind: 'worker', parentId: parent.id, id: w.id })}
              className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none"
            >
              {running && !waiting ? (
                <LoaderCircle className="size-3.5 shrink-0 animate-spin text-primary" />
              ) : (
                <StatusDot status={dot} />
              )}
              <ChildOriginMark origin={origin} provider={w.provider} size={14} />
              <ChildDisplayTitle
                child={child}
                className={cn('font-medium', running && !waiting ? 'light-sweep-text' : 'text-foreground')}
              />
              <ChildOriginBadge badge={badge} />
              <span className="flex-1" />
              {w.model && w.provider !== parent.provider && (
                <span className="hidden max-w-44 shrink-0 truncate text-[11.5px] text-(--fg-faint) sm:inline">
                  {formatModelDisplay(w.provider, w.model, providers)}
                </span>
              )}
              {canApply && diff && (diff.additions > 0 || diff.deletions > 0) && (
                <span className="shrink-0 font-mono text-[11px]">
                  <span className="text-(--success)">+{diff.additions}</span>{' '}
                  <span className="text-(--danger)">−{diff.deletions}</span>
                </span>
              )}
              {settledTag && <span className={cn('shrink-0 text-[11px]', settledTag.cls)}>{settledTag.label}</span>}
            </button>
            <div className="flex shrink-0 items-center gap-1.5">
              {canApply && (
                <Button
                  size="sm"
                  variant="secondary"
                  className="h-6 px-2 text-[11.5px]"
                  onClick={() => void applyWorkerChanges(w)}
                >
                  <Check className="size-3" />
                  {t('Apply')}
                </Button>
              )}
              {canCopy && (
                <Button
                  size="sm"
                  variant="secondary"
                  className="h-6 px-2 text-[11.5px]"
                  onClick={() => void applyWorkerChanges(w)}
                >
                  <Copy className="size-3" />
                  {t('Copy')}
                </Button>
              )}
              {running && (
                <button
                  type="button"
                  title={t('Stop')}
                  aria-label={t('Stop')}
                  onClick={() => stopAgent(w.id)}
                  className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-background hover:text-(--danger)"
                >
                  <Square className="size-3 fill-current" />
                </button>
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}

const firstSeen = new Map<string, number>()
const MAX_FIRST_SEEN = 200

function recordFirstSeen(key: string, now: number): number {
  const existing = firstSeen.get(key)
  if (existing !== undefined) return existing
  firstSeen.set(key, now)
  if (firstSeen.size > MAX_FIRST_SEEN) {
    const oldest = firstSeen.keys().next().value
    if (oldest !== undefined) firstSeen.delete(oldest)
  }
  return now
}

function useSecondTick(on: boolean): void {
  const [, tick] = useState(0)
  useEffect(() => {
    if (!on) return
    return subscribeTick(() => tick((n) => n + 1))
  }, [on])
}

function stopAll(agentId: string, pieces: WorkPiece[]): void {
  for (const p of pieces) if (p.stopToken) stopBackground(agentId, p.id, p.stopToken)
}

function LiveChildRow({ child, parentProvider }: { child: UnifiedChild; parentProvider?: string }) {
  const worker = child.kind === 'worker' ? child.worker : undefined
  const sub = child.kind === 'native' ? child.subagent : undefined
  const running = isChildRunning(child)
  const waiting = isChildWaiting(child)
  const activeRun = running && !waiting
  const nameFormat = useSettings((s) => s.subtaskNameFormat)
  const origin = childOrigin(child, parentProvider)
  const fullLabel = useFormattedChildName({ child })
  const badge = childDistinctBadge(child, parentProvider, nameFormat)

  const now = Date.now()
  if (sub && running) recordFirstSeen(`sub:${sub.id}`, now)
  const workerElapsed = useElapsed(
    activeRun && !!worker,
    worker ? worker.lastUserMessageAt || worker.createdAt : undefined,
  )
  useSecondTick(activeRun && !!sub)
  const subElapsed =
    activeRun && sub
      ? runTime(Math.max(1, Math.floor((Date.now() - (firstSeen.get(`sub:${sub.id}`) ?? now)) / 1000)))
      : ''
  const elapsed = worker ? workerElapsed : subElapsed

  const activityCache = useRef<{ worker: Agent | undefined; items: unknown; result: string }>({
    worker: undefined,
    items: undefined,
    result: '',
  })
  const selectWorkerActivity = useCallback(
    (s: ReturnType<typeof useApp.getState>) => {
      if (!worker) return ''
      const items = s.timelines[worker.id]?.items
      if (worker === activityCache.current.worker && items === activityCache.current.items) {
        return activityCache.current.result
      }
      const result = workerActivitySummary(worker, items)
      activityCache.current = { worker, items, result }
      return result
    },
    [worker],
  )
  const workerActivity = useApp(selectWorkerActivity)
  const activity = worker ? workerActivity : sub ? nativeSubagentSubtitle(sub) : ''

  return (
    <div
      className="group/lw -mx-1.5 flex h-[30px] items-center gap-2 rounded-lg px-1.5 transition-colors hover:bg-(--hl)"
      data-testid="live-worker-row"
    >
      <button
        type="button"
        onClick={() => openChildView({ kind: child.kind, parentId: child.parentId, id: child.id })}
        className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <span className="flex size-4 shrink-0 items-center justify-center">
          {waiting ? (
            <span className="size-2 rounded-full bg-(--dot-warning)" />
          ) : (
            <LoaderCircle className="size-3.5 animate-spin text-primary" />
          )}
        </span>
        <ChildOriginMark origin={origin} provider={child.provider} size={13} />
        <ChildDisplayTitle
          child={child}
          className={cn('text-[12.5px] font-medium', activeRun ? 'light-sweep-text' : 'text-foreground')}
          title={worker?.model ? `${fullLabel} (${worker.model})` : fullLabel}
        />
        <ChildOriginBadge badge={badge} />
        {activity && (
          <span
            className={cn(
              'hidden min-w-0 flex-1 truncate text-[12px] sm:inline',
              waiting ? 'font-medium text-(--warn)' : 'text-(--fg-faint)',
            )}
            title={activity}
          >
            {activity}
          </span>
        )}
      </button>
      <div className="flex shrink-0 items-center gap-1.5">
        {elapsed && <span className="text-[11.5px] text-(--fg-faint) tabular-nums">{elapsed}</span>}
        {worker && running && (
          <button
            type="button"
            title={t('Stop sub-agent')}
            aria-label={t('Stop sub-agent')}
            onClick={() => stopAgent(worker.id)}
            className="flex size-5 items-center justify-center rounded-md text-muted-foreground hover:bg-background hover:text-(--danger)"
          >
            <Square className="size-2.5 fill-current" />
          </button>
        )}
        {sub && running && sub.stopToken && (
          <button
            type="button"
            title={t('Stop sub-agent')}
            aria-label={t('Stop sub-agent')}
            onClick={() => stopBackground(child.parentId, sub.id, sub.stopToken!)}
            className="flex size-5 items-center justify-center rounded-md text-muted-foreground hover:bg-background hover:text-(--danger)"
          >
            <Square className="size-2.5 fill-current" />
          </button>
        )}
        <ChevronRight className="size-3.5 text-(--fg-faint) opacity-60 transition-opacity group-hover/lw:opacity-100" />
      </div>
    </div>
  )
}

export function BackgroundWorkLine({ agent }: { agent: Agent }) {
  useZh()
  const managedWorkers = useApp(useShallow((s) => supervisedWorkersOf(s.agents, agent.id)))
  const subs = useConversation((s) => s.subagents[agent.id] ?? NO_SUBS)
  const background = useConversation((s) => s.background[agent.id] ?? NO_WORK)
  const work = useMemo(() => backgroundWork(background, NO_SUBS), [background])
  const activeChildren = useMemo(
    () =>
      summarizeUnifiedChildren(agent.id, agent, managedWorkers, subs).all.filter(
        (c) => isChildRunning(c) || isChildWaiting(c),
      ),
    [agent, managedWorkers, subs],
  )
  const parentRunning = isRunning(agent)
  const waitingOnWorkers = isWaitingOnWorkers(agent)
  const showLiveWorkers = activeChildren.length > 0 || waitingOnWorkers
  const showWaitingHeader = waitingOnWorkers && !parentRunning
  const waitingCount = activeChildren.length || agent.waitingOnWorkers || 1
  const activeNotifyingWorkers = managedWorkers.filter((w) => isRunning(w) && w.lineage?.notifyParent).length
  const pendingInbox = agent.pendingInboxCount ?? 0
  const paused = isCollaborationPaused(agent)
  const showPendingInbox =
    pendingInbox > 0 && activeNotifyingWorkers === 0 && !parentRunning && !paused && !waitingOnWorkers
  const [details, setDetails] = useState(false)
  const now = Date.now()
  for (const p of work?.pieces ?? []) recordFirstSeen(p.id, now)
  const only = work?.pieces.length === 1 ? work.pieces[0] : undefined
  useSecondTick(!!only)
  if (!work && !showLiveWorkers && !showPendingInbox) return null
  const commandsOnly = work ? work.pieces.every((p) => p.kind === 'command') : false
  const schedulesOnly = work ? work.pieces.every((p) => p.kind === 'schedule') : false
  const Icon = commandsOnly ? SquareTerminal : schedulesOnly ? Clock : CircleDashed
  const stoppable = work ? work.pieces.some((p) => p.stopToken) : false
  const fallbackKind = (kind: WorkPiece['kind']) =>
    kind === 'schedule' ? t('Schedule') : kind === 'command' ? t('Command') : t('Sub-agent')
  const under = work ? (only ? only.detail : work.pieces.map((p) => p.label || fallbackKind(p.kind)).join(t(', '))) : ''
  const secs = only ? Math.max(1, Math.floor((now - (firstSeen.get(only.id) ?? now)) / 1000)) : 0
  const link =
    'shrink-0 rounded-md px-1.5 py-0.5 text-[12px] text-muted-foreground outline-none hover:bg-(--hl) hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40'
  return (
    <div className="flex flex-col gap-2 px-6 pt-1 pb-2" data-find-skip="" data-testid="background-work">
      {showLiveWorkers && (
        <div
          className="flex flex-col rounded-2xl border border-border/75 bg-card/80 px-3 py-2 shadow-xs backdrop-blur-md"
          data-testid="live-workers"
        >
          {showWaitingHeader && (
            <div
              className={cn(
                'flex items-center gap-2',
                activeChildren.length > 0 && 'mb-1 border-b border-border/50 pb-1.5',
              )}
              data-testid="waiting-on-workers-header"
            >
              <Spark size={12} />
              <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-foreground/90">
                {tf(waitingCount === 1 ? 'Waiting on {} sub-agent' : 'Waiting on {} sub-agents', waitingCount)}
              </span>
              <button
                type="button"
                onClick={() => stopAgent(agent.id)}
                className="shrink-0 rounded-md px-1.5 py-0.5 text-[11.5px] text-muted-foreground transition-colors hover:bg-(--hl) hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                {t('Stop waiting')}
              </button>
            </div>
          )}
          {activeChildren.map((c) => (
            <LiveChildRow key={childKey(c)} child={c} parentProvider={agent.provider} />
          ))}
        </div>
      )}
      {showPendingInbox && (
        <div
          className="flex items-center gap-2 rounded-xl border border-primary/25 bg-primary/5 px-3 py-1.5 text-[12px]"
          data-testid="pending-inbox-banner"
        >
          <Spark size={12} />
          <span className="min-w-0 flex-1 truncate text-foreground">
            {tf(
              pendingInbox === 1 ? '{} subtask finished, awaiting summary' : '{} subtasks finished, awaiting summary',
              pendingInbox,
            )}
          </span>
          <Button
            size="sm"
            variant="secondary"
            className="h-6 px-2 text-[11.5px]"
            onClick={() => void resumeCollaboration(agent.id)}
          >
            <Play className="size-3" />
            {t('Summarize now')}
          </Button>
        </div>
      )}
      {work && (
        <div>
          <div className="flex min-h-[26px] items-center gap-2">
            <Icon className="size-[15px] shrink-0 text-muted-foreground" />
            <span
              className={cn(
                'min-w-0 truncate text-[13px] text-foreground/85',
                only?.command && only.label === only.command && 'font-mono text-[12px]',
              )}
              title={work.title}
            >
              {work.title}
            </span>
            <span className="flex-1" />
            {only && <span className="shrink-0 text-[12px] text-(--fg-faint) tabular-nums">{runTime(secs)}</span>}
            <button type="button" className={link} onClick={() => setDetails(true)}>
              {t('Details')}
            </button>
            {stoppable && (
              <button type="button" className={link} onClick={() => stopAll(agent.id, work.pieces)}>
                {t('Stop')}
              </button>
            )}
          </div>
          {under && <div className="truncate pl-[23px] text-[12px] text-(--fg-faint)">{under}</div>}
          <Dialog open={details} onOpenChange={setDetails}>
            <DialogContent className="sm:max-w-[520px]">
              <DialogHeader>
                <DialogTitle>{t('Background work')}</DialogTitle>
                <DialogDescription className="sr-only">{work.title}</DialogDescription>
              </DialogHeader>
              <div className="scroll-thin flex max-h-[60vh] flex-col gap-5 overflow-y-auto">
                {work.pieces.map((p) => (
                  <section key={p.id} className="flex flex-col gap-2">
                    <div className="flex items-baseline gap-3">
                      <h3 className="min-w-0 flex-1 truncate text-[13px] font-medium">
                        {p.label && p.label !== p.command ? p.label : fallbackKind(p.kind)}
                      </h3>
                      <span className="shrink-0 text-[12px] text-muted-foreground">
                        {p.kind === 'schedule' ? t('Scheduled') : t('Running')}
                      </span>
                    </div>
                    {p.command && (
                      <pre className="selectable rounded-lg border bg-muted/40 px-3 py-2 font-mono text-[12px] whitespace-pre-wrap break-words">
                        {p.command}
                      </pre>
                    )}
                    {p.detail && <span className="text-[12px] text-muted-foreground">{p.detail}</span>}
                    {p.stopToken && (
                      <div className="flex gap-2">
                        <Button
                          size="sm"
                          variant="outline"
                          aria-label={`${t('Stop')} ${p.label}`}
                          onClick={() => stopBackground(agent.id, p.id, p.stopToken!)}
                        >
                          {t('Stop')}
                        </Button>
                      </div>
                    )}
                  </section>
                ))}
              </div>
            </DialogContent>
          </Dialog>
        </div>
      )}
    </div>
  )
}

const NO_SUBS: Subagent[] = []
const NO_WORK: BackgroundItem[] = []

function TodoRows({
  lines,
  running,
  all,
  onToggle,
}: {
  lines: TodoLine[]
  running: boolean
  all: boolean
  onToggle: () => void
}) {
  const idx = lines.map((_, i) => i)
  const rank = [
    ...idx.filter((i) => lines[i].doing),
    ...idx.filter((i) => !lines[i].done && !lines[i].doing),
    ...idx.filter((i) => lines[i].done),
  ]
  const shown = all || lines.length <= TODO_SHOWN ? idx : rank.slice(0, TODO_SHOWN).sort((a, b) => a - b)
  const rest = rank.filter((i) => !shown.includes(i))
  let label = ''
  if (rest.length) {
    const said = (
      [
        [rest.filter((i) => lines[i].doing).length, '{} in progress'],
        [rest.filter((i) => !lines[i].done && !lines[i].doing).length, '{} pending'],
        [rest.filter((i) => lines[i].done).length, '{} completed'],
      ] as [number, string][]
    )
      .filter(([n]) => n > 0)
      .map(([n, key]) => tf(key, n))
    label = `… +${said.join(t(', '))}`
  } else if (all && lines.length > TODO_SHOWN) label = t('Show less')
  return (
    <div className="flex flex-col gap-0.5">
      {shown.map((i) => {
        const l = lines[i]
        return (
          <div key={i} className="flex h-[26px] items-center gap-2 px-2">
            {l.done ? (
              <Check className="size-[13px] shrink-0 text-(--dot-ok)" />
            ) : l.doing && running ? (
              <LoaderCircle className="size-[13px] shrink-0 animate-spin text-primary" />
            ) : l.doing ? (
              <CircleDot className="size-[13px] shrink-0 text-primary" />
            ) : (
              <CircleDashed className="size-[13px] shrink-0 text-(--fg-faint)" />
            )}
            <span
              className={cn(
                'min-w-0 flex-1 truncate text-[12px]',
                l.doing ? 'font-semibold text-foreground' : l.done ? 'text-muted-foreground' : 'text-foreground/85',
              )}
            >
              {l.doing && running ? l.doing : l.text}
            </span>
          </div>
        )
      })}
      {label && (
        <button
          type="button"
          onClick={onToggle}
          className="flex h-[26px] items-center rounded-lg px-2 text-left text-[12px] text-(--fg-faint) hover:bg-(--hl)"
        >
          {label}
        </button>
      )}
    </div>
  )
}

function TrackTab({
  open,
  onClick,
  shrink,
  testId,
  children,
}: {
  open: boolean
  onClick: () => void
  shrink?: boolean
  testId?: string
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-expanded={open}
      data-testid={testId}
      className={cn(
        'flex h-7 min-w-0 items-center gap-1.5 rounded-full px-2 text-[12px] outline-none hover:bg-(--hl) focus-visible:ring-2 focus-visible:ring-ring/40',
        shrink ? 'shrink' : 'shrink-0',
        open && 'bg-(--hl)',
      )}
    >
      {children}
      {open ? (
        <ChevronDown className="size-[13px] shrink-0 text-(--fg-faint)" />
      ) : (
        <ChevronRight className="size-[13px] shrink-0 text-(--fg-faint)" />
      )}
    </button>
  )
}

export function ElsewhereBar({ agent }: { agent: Agent }) {
  const elsewhere = useConversation((s) => !!agent.sessionId && s.elsewhere.includes(agent.sessionId))
  const [asking, setAsking] = useState(false)
  if (!elsewhere || !agent.sessionId || isRunning(agent)) return null
  const session = agent.sessionId
  const short = session.slice(0, 8)
  return (
    <div className="mb-2 flex items-center gap-3 rounded-xl border bg-card px-3 py-2 shadow-sm" data-testid="elsewhere">
      <SquareTerminal className="size-[15px] shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 text-[12px] text-muted-foreground">
        {tf('Open in a Claude Code background session ({}): messages sent here fail until it is closed there', short)}
      </span>
      <Button size="sm" variant="outline" onClick={() => setAsking(true)}>
        {t('Close it there')}
      </Button>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={t('Close it there?')}
        description={tf(
          "Claude Code's background session {} stops: what it is doing there ends. Its conversation is kept, and goes on here",
          short,
        )}
        confirm={t('Close it')}
        cancel={t('Cancel')}
        destructive
        onConfirm={() => void closeElsewhere(session)}
      />
    </div>
  )
}

export function JumpToEnd({ shown, onClick }: { shown: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={t('Go to the end')}
      title={t('Go to the end')}
      className={cn(
        'group/jump absolute -top-12 left-1/2 z-10 flex size-9 -translate-x-1/2 items-center justify-center rounded-full border bg-background shadow-md transition-opacity hover:bg-secondary active:opacity-75',
        shown ? 'pointer-events-auto opacity-100' : 'pointer-events-none opacity-0',
      )}
    >
      <ArrowDown className="size-4 text-muted-foreground group-hover/jump:text-foreground" />
    </button>
  )
}
