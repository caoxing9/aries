import {
  AlertTriangle,
  ArrowDown,
  ArrowUpRight,
  Check,
  CircleDashed,
  CircleDot,
  Clock,
  Columns2,
  Copy,
  ChevronDown,
  ChevronRight,
  FolderOutput,
  GitBranch,
  ListTodo,
  LoaderCircle,
  Play,
  ShieldCheck,
  Square,
  SquareTerminal,
  Users,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { t, tf, useZh } from '@/i18n'
import { isCollaborationPaused, MAX_CONSECUTIVE_WORKER_FAILURES } from '@aries/core/attention'
import {
  type Agent,
  groupWorkersByPhase,
  isRunning,
  isWorkerActionableForApply,
  supervisedWorkersOf,
} from '@aries/core/model'
import { conversationTitle } from '@aries/core/sidebar'
import { activeTodos, type TodoLine } from '@aries/core/timeline'
import { cn } from '@/lib/utils'
import { stopAgent, useApp } from '@/store/app'
import { useSettings } from '@/store/settings'
import {
  type BackgroundItem,
  backgroundWork,
  sortSubagents,
  type Subagent,
  type WorkPiece,
} from '@aries/core/conversation'
import { runTime } from '@aries/core/text'
import { formatModelDisplay } from '@aries/core/mentions'
import { Mark } from '../composer/marks'
import {
  applyWorkerChanges,
  dismissProblem,
  openWorkersCompare,
  openWorkerView,
  resumeCollaboration,
} from '../orchestration'
import { subscribeTick, useElapsed, workerActivitySummary } from '../orchestration/activity'
import { Spark } from '../shell/StatusMark'
import { StatusDot } from '../StatusDot'
import { closeElsewhere, openSubagent, stopBackground, useConversation } from './store'

const TODO_SHOWN = 3

type Part = 'todo' | 'swarm' | 'workers'

/**
 * The agent's single active task list and read-only Swarm board pinned over the composer:
 * - Tasks whenever an incomplete task list exists (both while running and when paused/interrupted)
 * - Swarm workers whenever the conversation has an Antigravity Swarm (live or completed, read-only)
 */
export function WorkTracks({ agent }: { agent: Agent }) {
  useZh()
  const agents = useApp((s) => s.agents)
  const todos = useApp((s) => activeTodos(s.timelines[agent.id]?.items))
  const subs = useConversation((s) => s.subagents[agent.id] ?? NO_SUBS)
  const swarmWorkers = useMemo(() => sortSubagents(subs.filter((s) => s.swarm)), [subs])
  const managedWorkers = useMemo(() => supervisedWorkersOf(agents, agent.id), [agents, agent.id])
  const [chosen, setChosen] = useState<Part | null | undefined>(undefined)
  const [allTodos, setAllTodos] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  useEffect(() => {
    setChosen(undefined)
    setAllTodos(false)
    setConfirmDiscard(false)
  }, [agent.id])
  const running = isRunning(agent)
  const display = useSettings((s) => s.orchestrationDisplay)
  const paused = isCollaborationPaused(agent)
  const pendingInbox = agent.pendingInboxCount ?? 0
  useEffect(() => {
    if (!paused || pendingInbox === 0) setConfirmDiscard(false)
  }, [paused, pendingInbox])
  const parts: Part[] = []
  // One authoritative active checklist pinned over the composer (while running and while paused mid-way).
  if (todos) parts.push('todo')
  // OpenCode-style Live Activity Pill: only surfaces above the composer while workers are
  // actively running, awaiting approval, or have genuinely actionable user-owned deliverables.
  // Historical completed subtasks live in the folded timeline run and Summary card (never duplicated here).
  const liveOrActionableWorkers = useMemo(
    () => managedWorkers.filter((w) => isRunning(w) || w.pending.length > 0 || isWorkerActionableForApply(w, agent)),
    [managedWorkers, agent],
  )
  const showWorkersTray =
    liveOrActionableWorkers.length > 0 &&
    display === 'inline' &&
    (liveOrActionableWorkers.length > 1 || liveOrActionableWorkers.some((w) => !isRunning(w) && w.pending.length === 0))
  if (showWorkersTray) parts.push('workers')
  if (swarmWorkers.length > 0) parts.push('swarm')
  if (!parts.length && !paused) return null
  // Default open to the compact 3-row task preview while running so live steps stay visible without scrolling.
  const want = chosen === undefined ? (running && parts.includes('todo') ? 'todo' : null) : chosen
  const open = want && parts.includes(want) ? want : null
  const toggle = (part: Part) => setChosen(open === part ? null : part)
  const swarmTitle = swarmWorkers.find((w) => w.swarmTitle)?.swarmTitle
  const swarmRunning = swarmWorkers.filter((w) => w.status === 'running').length
  const swarmDone = swarmWorkers.filter((w) => w.status === 'completed').length
  const swarmFailed = swarmWorkers.filter((w) => w.status === 'failed').length
  const swarmStats = [
    ...(swarmRunning > 0 ? [tf('{} working', swarmRunning)] : []),
    ...(swarmDone > 0 ? [tf('{} done', swarmDone)] : []),
    ...(swarmFailed > 0 ? [tf('{} failed', swarmFailed)] : []),
  ].join(' · ')
  const wNeeds = liveOrActionableWorkers.filter((w) => w.pending.length > 0).length
  const wRunning = liveOrActionableWorkers.filter((w) => isRunning(w) && w.pending.length === 0).length
  const wReady = liveOrActionableWorkers.filter((w) => !isRunning(w) && w.pending.length === 0).length
  const workerStats = [
    ...(wNeeds > 0 ? [tf('{} needs you', wNeeds)] : []),
    ...(wRunning > 0 ? [tf('{} active', wRunning)] : []),
    ...(wRunning > 0 && pendingInbox > 0 ? [tf('{} finished', pendingInbox)] : []),
    ...(wReady > 0 ? [tf('{} ready', wReady)] : []),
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
          {parts.includes('workers') && (
            <TrackTab
              open={open === 'workers'}
              onClick={() => toggle('workers')}
              shrink
              testId="work-tracks-workers-toggle"
            >
              {wRunning > 0 ? <Spark size={12} /> : <Users className="size-3.5 shrink-0 text-primary" />}
              <span className="shrink-0 font-medium text-foreground/80">
                {wRunning > 0 || wNeeds > 0 ? t('Live activity') : tf('Workers · {}', liveOrActionableWorkers.length)}
              </span>
              {workerStats && (
                <span className={cn('min-w-0 shrink truncate', wRunning > 0 ? 'text-primary' : 'text-(--fg-faint)')}>
                  {workerStats}
                </span>
              )}
            </TrackTab>
          )}
          {parts.includes('swarm') && (
            <TrackTab open={open === 'swarm'} onClick={() => toggle('swarm')} shrink>
              <Users className="size-3.5 shrink-0 text-primary" />
              <span className="shrink-0 font-medium text-foreground/80">
                {swarmTitle ? `${swarmTitle} · ${swarmWorkers.length}` : tf('Swarm · {}', swarmWorkers.length)}
              </span>
              {swarmStats && <span className="min-w-0 shrink truncate text-(--fg-faint)">{swarmStats}</span>}
            </TrackTab>
          )}
          {open === 'workers' && liveOrActionableWorkers.length >= 2 && (wReady > 0 || pendingInbox > 0) && (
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
          {open === 'workers' && <ManagedWorkersBoard parent={agent} workers={liveOrActionableWorkers} />}
          {open === 'swarm' && <SwarmBoard agentId={agent.id} workers={swarmWorkers} />}
        </div>
      )}
    </div>
  )
}

/** Interactive board of active or actionable Aries-orchestrated supervised workers (grouped by phase when concurrent). */
function ManagedWorkersBoard({ parent, workers }: { parent: Agent; workers: Agent[] }) {
  const providers = useApp((s) => s.providers)
  const phases = useMemo(() => groupWorkersByPhase(workers, parent), [workers, parent])
  const showPhaseHeaders = phases.length > 1 || (phases.length === 1 && !!phases[0]?.wakeGroupId)
  return (
    <div className="flex flex-col gap-1" data-testid="workers-board">
      {phases.map((phase) => (
        <div key={phase.id} className="flex flex-col gap-0.5">
          {showPhaseHeaders && (
            <div className="flex items-center gap-1.5 px-2.5 pt-1 text-[10.5px] font-medium text-muted-foreground">
              <span className="truncate">{phase.label}</span>
              <span className="tabular-nums opacity-75">· {phase.workers.length}</span>
            </div>
          )}
          {phase.workers.map((w) => {
            const running = isRunning(w)
            const dot = w.pending.length ? 'needs-you' : running ? 'running' : w.status === 'error' ? 'failed' : 'done'
            const lineage = w.lineage
            const diff = lineage?.diffStat
            const isIsoDir = lineage?.isolation === 'isolated-dir'
            const actionable = isWorkerActionableForApply(w, parent)
            const canApply = lineage?.isolation === 'worktree' && actionable
            const canCopy = isIsoDir && actionable
            return (
              <div
                key={w.id}
                className="group/w flex min-h-[34px] w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12.5px] hover:bg-(--hl)"
              >
                <button
                  type="button"
                  onClick={() => openWorkerView(parent.id, w.id)}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none"
                >
                  <StatusDot status={dot} />
                  <Mark provider={w.provider} size={17} />
                  <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                    {lineage?.label || w.title}
                  </span>
                  {w.model && (
                    <span className="hidden max-w-44 shrink-0 truncate text-[11.5px] text-muted-foreground sm:inline">
                      {formatModelDisplay(w.provider, w.model, providers)}
                    </span>
                  )}
                  {lineage?.isolation === 'shared-readonly' && (
                    <span className="flex shrink-0 items-center gap-0.5 rounded bg-primary/10 px-1.5 py-0.5 text-[10.5px] font-medium text-primary">
                      <ShieldCheck className="size-3" />
                      {t('Read-only')}
                    </span>
                  )}
                  {lineage?.isolation === 'worktree' && (
                    <span className="flex shrink-0 items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 text-[10.5px] text-muted-foreground">
                      <GitBranch className="size-3" />
                      {t('Worktree')}
                    </span>
                  )}
                  {isIsoDir && (
                    <span className="flex shrink-0 items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 text-[10.5px] text-muted-foreground">
                      <FolderOutput className="size-3" />
                      {t('Isolated folder')}
                    </span>
                  )}
                  {canApply && diff && (diff.additions > 0 || diff.deletions > 0) && (
                    <span className="shrink-0 font-mono text-[11px]">
                      <span className="text-(--success)">+{diff.additions}</span>{' '}
                      <span className="text-(--danger)">−{diff.deletions}</span>
                    </span>
                  )}
                  {lineage?.appliedAt && <span className="shrink-0 text-[11px] text-(--success)">{t('Applied')}</span>}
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
      ))}
    </div>
  )
}

function swarmStatusLabel(status: string): string {
  switch (status) {
    case 'running':
      return t('Working')
    case 'completed':
      return t('Done')
    case 'failed':
      return t('Failed')
    case 'canceled':
      return t('Stopped')
    default:
      return status
  }
}

/** Read-only Swarm worker board: click any worker to inspect its transcript. */
function SwarmBoard({ agentId, workers }: { agentId: string; workers: Subagent[] }) {
  return (
    <div className="flex flex-col gap-0.5" data-testid="swarm-board">
      {workers.map((w) => {
        const dot =
          w.status === 'running' ? 'running' : w.status === 'failed' ? 'failed' : w.status === 'completed' ? 'done' : ''
        const detail = w.subtitle.replace(/^swarm\s*·?\s*/i, '').trim()
        return (
          <button
            key={w.id}
            type="button"
            onClick={() => openSubagent(agentId, w.id)}
            className="flex min-h-[28px] w-full items-center gap-2 rounded-lg px-2 py-1 text-left text-[12px] outline-none hover:bg-(--hl) focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <StatusDot status={dot} />
            <span className="shrink-0 font-mono font-medium text-foreground">{w.title}</span>
            {detail && <span className="min-w-0 flex-1 truncate text-muted-foreground">{detail}</span>}
            {!detail && <span className="flex-1" />}
            <span className="shrink-0 text-[11px] text-(--fg-faint)">{swarmStatusLabel(w.status)}</span>
            <ArrowUpRight className="size-3 shrink-0 text-(--fg-faint)" />
          </button>
        )
      })}
    </div>
  )
}

/** When this window first saw each piece of background work: how long it has run, when the service does not say. */
const firstSeen = new Map<string, number>()

/** Ticks every second while shown (shared 1s clock). */
function useSecondTick(on: boolean): void {
  const [, tick] = useState(0)
  useEffect(() => {
    if (!on) return
    return subscribeTick(() => tick((n) => n + 1))
  }, [on])
}

/** Stops every piece of `pieces` that can be stopped. */
function stopAll(agentId: string, pieces: WorkPiece[]): void {
  for (const p of pieces) if (p.stopToken) stopBackground(agentId, p.id, p.stopToken)
}

/** One live orchestrated worker row rendered directly in the main conversation timeline footer. */
function LiveWorkerRow({ parentId, worker: w }: { parentId: string; worker: Agent }) {
  const running = isRunning(w)
  const waiting = w.pending.length > 0
  const activeRun = running && !waiting
  const elapsed = useElapsed(activeRun, w.lastUserMessageAt || w.createdAt)
  const activity = useApp((s) => workerActivitySummary(w, s.timelines[w.id]?.items))
  const lineage = w.lineage
  const isRo = lineage?.isolation === 'shared-readonly' || lineage?.role === 'reviewer' || lineage?.role === 'side'
  const isWt = lineage?.isolation === 'worktree'
  return (
    <div
      className="group/lw flex items-start gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-(--hl)"
      data-testid="live-worker-row"
    >
      <button
        type="button"
        onClick={() => openWorkerView(parentId, w.id)}
        className="flex min-w-0 flex-1 items-start gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <span className="mt-[3px] flex size-3.5 shrink-0 items-center justify-center">
          {waiting ? <span className="size-2 rounded-full bg-(--dot-warning)" /> : <Spark size={12} />}
        </span>
        <span className="mt-[2px] flex shrink-0 items-center">
          <Mark provider={w.provider} size={16} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <span
              className={cn(
                'min-w-0 truncate text-[13px] leading-5 font-medium',
                activeRun ? 'light-sweep-text' : 'text-foreground',
              )}
              title={w.model ? `${lineage?.label || conversationTitle(w)} (${w.model})` : undefined}
            >
              {lineage?.label || conversationTitle(w)}
            </span>
            {!lineage?.notifyParent && isRo && (
              <span className="flex shrink-0 items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 text-[10.5px] text-muted-foreground">
                <ShieldCheck className="size-2.5" />
                {lineage?.role === 'side' ? t('Side chat') : t('Read-only')}
              </span>
            )}
            {isWt && (
              <span className="flex shrink-0 items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 text-[10.5px] text-muted-foreground">
                <GitBranch className="size-2.5" />
                {t('Worktree')}
              </span>
            )}
          </span>
          {activity && (
            <span
              className={cn('truncate text-[12px]', waiting ? 'font-medium text-(--warn)' : 'text-muted-foreground')}
              title={activity}
            >
              {activity}
            </span>
          )}
        </span>
      </button>
      <div className="flex h-5 shrink-0 items-center gap-1.5">
        {elapsed && <span className="text-[11.5px] text-(--fg-faint) tabular-nums">{elapsed}</span>}
        <button
          type="button"
          onClick={() => openWorkerView(parentId, w.id)}
          className="rounded-md px-1.5 py-0.5 text-[11.5px] text-muted-foreground hover:bg-background hover:text-foreground"
        >
          {t('Inspect')}
        </button>
        {running && (
          <button
            type="button"
            title={t('Stop worker')}
            aria-label={t('Stop worker')}
            onClick={() => stopAgent(w.id)}
            className="flex size-5 items-center justify-center rounded-md text-muted-foreground hover:bg-background hover:text-(--danger)"
          >
            <Square className="size-2.5 fill-current" />
          </button>
        )}
      </div>
    </div>
  )
}

/**
 * What the agent has going outside its turn, as T3 Code has it: one line
 * at the conversation's end (where the working line is), plus any live
 * Aries-orchestrated supervised workers (delegated tasks, reviews, side chats)
 * so the main conversation visibly tracks them while they work and before
 * their results arrive.
 */
export function BackgroundWorkLine({ agent }: { agent: Agent }) {
  useZh()
  const agents = useApp((s) => s.agents)
  const subs = useConversation((s) => s.subagents[agent.id] ?? NO_SUBS)
  const background = useConversation((s) => s.background[agent.id] ?? NO_WORK)
  const work = useMemo(() => backgroundWork(background, subs), [background, subs])
  const display = useSettings((s) => s.orchestrationDisplay)
  const activeWorkers = useMemo(
    () => supervisedWorkersOf(agents, agent.id).filter((w) => isRunning(w) || w.pending.length > 0),
    [agents, agent.id],
  )
  // Avoid duplicating multi-worker lists when the compact Live Activity Pill above the composer owns 2+ live workers.
  const inlineLiveWorkers = display === 'inline' && activeWorkers.length >= 2 ? [] : activeWorkers
  const activeNotifyingWorkers = activeWorkers.filter((w) => w.lineage?.notifyParent).length
  const pendingInbox = agent.pendingInboxCount ?? 0
  const paused = isCollaborationPaused(agent)
  // Only surface the manual "Summarize now" recovery bar when NO notifying workers are still running
  // (during a normal cohort wait, siblings are still running and auto-summarize happens once they finish).
  const showPendingInbox = pendingInbox > 0 && activeNotifyingWorkers === 0 && !isRunning(agent) && !paused
  const [details, setDetails] = useState(false)
  const now = Date.now()
  for (const p of work?.pieces ?? []) if (!firstSeen.has(p.id)) firstSeen.set(p.id, now)
  const only = work?.pieces.length === 1 ? work.pieces[0] : undefined
  useSecondTick(!!only)
  if (!work && inlineLiveWorkers.length === 0 && !showPendingInbox) return null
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
      {inlineLiveWorkers.length > 0 && (
        <div className="rounded-xl border border-border/80 bg-card/75 p-1 shadow-2xs" data-testid="live-workers">
          <div className="flex flex-col gap-0.5">
            {inlineLiveWorkers.map((w) => (
              <LiveWorkerRow key={w.id} parentId={agent.id} worker={w} />
            ))}
          </div>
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
                    <div className="flex gap-2">
                      {p.kind === 'subagent' && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            setDetails(false)
                            openSubagent(agent.id, p.id)
                          }}
                        >
                          {t('Open sub-agent')}
                        </Button>
                      )}
                      {p.stopToken && (
                        <Button
                          size="sm"
                          variant="outline"
                          aria-label={`${t('Stop')} ${p.label}`}
                          onClick={() => stopBackground(agent.id, p.id, p.stopToken!)}
                        >
                          {t('Stop')}
                        </Button>
                      )}
                    </div>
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

/** A todo list as Claude Code shows it: three at most when folded (under way first, then to do, then done), the rest one line. */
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

/**
 * Over the composer of a conversation whose Claude Code session runs in
 * the background on this Mac: messages from here fail while it does, so
 * it is said before one is sent, with a way to close it there.
 */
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

/** To the end of the conversation, as Claude's: one disc, centred just above the composer, whenever the list is more than a screen from its end. */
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
