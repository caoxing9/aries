// Tree-view rendering of supervised orchestration child workers underneath
// their parent conversation in the sidebar (active when `orchestrationDisplay`
// is `'sidebar-tree'`), with live flowing SVG branch connectors, Aries Spark
// indicators, real-time elapsed timers, and hover activity tooltips.

import { Archive, Check, ChevronDown, Ellipsis, GitBranch, ShieldCheck, Square } from 'lucide-react'
import { useState } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { t } from '@/i18n'
import { type Agent, isRunning } from '@aries/core/model'
import { conversationTitle, rowStatus } from '@aries/core/sidebar'
import { cn } from '@/lib/utils'
import { openAgent, stopAgent, useApp } from '@/store/app'
import { Mark } from '../composer/marks'
import { Spark, StatusMark } from '../shell/StatusMark'
import { useElapsed, workerActivitySummary } from './activity'
import { applyWorkerChanges, cleanupWorker, openWorkerView, useOrchestration } from './store'

/** Compact fold toggle shown beside the parent conversation row in sidebar-tree mode. */
export function SidebarTreeToggle({
  count,
  runningCount = 0,
  waitingCount = 0,
  expanded,
  onToggle,
}: {
  count: number
  runningCount?: number
  waitingCount?: number
  expanded: boolean
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      aria-label={t('Subtasks')}
      title={t('Subtasks')}
      onClick={(e) => {
        e.stopPropagation()
        onToggle()
      }}
      className={cn(
        'mr-1 flex h-[18px] shrink-0 items-center gap-0.5 rounded-full px-1.5 text-[10.5px] font-medium transition-colors',
        waitingCount > 0
          ? 'bg-(--dot-warning)/15 text-(--dot-warning) hover:bg-(--dot-warning)/22'
          : runningCount > 0
            ? 'bg-primary/12 text-primary hover:bg-primary/20'
            : 'bg-foreground/[0.06] text-muted-foreground hover:bg-foreground/[0.12] hover:text-foreground',
      )}
      data-testid="sidebar-tree-toggle"
      data-running={runningCount > 0 || undefined}
    >
      {runningCount > 0 && <Spark size={10} />}
      <span>{count}</span>
      <ChevronDown className={cn('size-2.5 transition-transform', !expanded && '-rotate-90')} />
    </button>
  )
}

/** Indented tree branch listing a conversation's supervised child workers. */
export function SidebarWorkerTree({ parentId, workers }: { parentId: string; workers: Agent[] }) {
  const openWorker = useOrchestration((s) => (s.openWorker?.parentId === parentId ? s.openWorker : null))
  const parentOpen = useApp((s) => s.view.kind === 'workspace' && s.view.agentId === parentId)
  if (!workers.length) return null

  // Index of the last running (or waiting) child so the vertical trunk glows continuously down to it.
  let lastRunningIdx = -1
  let lastWaitingIdx = -1
  workers.forEach((w, i) => {
    if (w.pending.length > 0) lastWaitingIdx = i
    else if (isRunning(w)) lastRunningIdx = i
  })

  return (
    <div className="relative mx-2 mb-1 pl-4" data-testid="sidebar-worker-tree">
      {workers.map((w, idx) => (
        <SidebarWorkerRow
          key={w.id}
          parentId={parentId}
          worker={w}
          isLast={idx === workers.length - 1}
          trunkFlowBelow={idx < lastRunningIdx}
          trunkWarnBelow={idx < lastWaitingIdx && idx >= lastRunningIdx}
          selected={parentOpen && openWorker?.workerId === w.id}
        />
      ))}
    </div>
  )
}

/** Animated SVG tree branch: flows continuously from parent into active running workers. */
function TreeConnector({
  isLast,
  running,
  waiting,
  failed,
  trunkFlowBelow,
  trunkWarnBelow,
}: {
  isLast: boolean
  running: boolean
  waiting: boolean
  failed: boolean
  trunkFlowBelow: boolean
  trunkWarnBelow: boolean
}) {
  const curvePath = 'M 1.5 0 V 9 Q 1.5 14 6.5 14 H 12'
  const trunkPath = 'M 1.5 0 V 28'

  const branchStroke = waiting
    ? 'var(--dot-warning)'
    : running
      ? 'color-mix(in srgb, var(--primary) 34%, transparent)'
      : failed
        ? 'color-mix(in srgb, var(--dot-danger) 55%, transparent)'
        : 'color-mix(in srgb, var(--border) 95%, transparent)'

  const lowerTrunkStroke = trunkFlowBelow
    ? 'color-mix(in srgb, var(--primary) 34%, transparent)'
    : trunkWarnBelow
      ? 'var(--dot-warning)'
      : 'color-mix(in srgb, var(--border) 95%, transparent)'

  return (
    <svg
      aria-hidden
      viewBox="0 0 12 28"
      width="12"
      height="28"
      fill="none"
      className="pointer-events-none absolute top-0 -left-3 h-[28px] w-3 overflow-visible"
    >
      {/* Lower vertical trunk continuing to siblings below */}
      {!isLast && (
        <path
          d={trunkPath}
          stroke={lowerTrunkStroke}
          strokeWidth={trunkFlowBelow || trunkWarnBelow ? 1.25 : 1}
          strokeLinecap="round"
        />
      )}
      {!isLast && trunkFlowBelow && (
        <path
          d={trunkPath}
          stroke="var(--primary)"
          strokeWidth="1.5"
          strokeLinecap="round"
          className="tree-flow-stroke"
        />
      )}

      {/* Curved L-branch entering this child row */}
      <path
        d={curvePath}
        stroke={branchStroke}
        strokeWidth={running || waiting ? 1.25 : 1}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {running && (
        <path
          d={curvePath}
          stroke="var(--primary)"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="tree-flow-stroke"
        />
      )}
    </svg>
  )
}

/** Subscribes to live timeline activity ONLY while the tooltip is open, avoiding per-token row re-renders. */
function WorkerTooltipBody({
  worker,
  label,
  activeRun,
  elapsed,
}: {
  worker: Agent
  label: string
  activeRun: boolean
  elapsed: string
}) {
  const activity = useApp((s) => workerActivitySummary(worker, s.timelines[worker.id]?.items))
  return (
    <div className="flex flex-col gap-0.5">
      <span className="font-medium">{label}</span>
      <span className="opacity-80">
        {activity}
        {activeRun && elapsed ? ` · ${elapsed}` : ''}
      </span>
    </div>
  )
}

function SidebarWorkerRow({
  parentId,
  worker: w,
  isLast,
  trunkFlowBelow,
  trunkWarnBelow,
  selected,
}: {
  parentId: string
  worker: Agent
  isLast: boolean
  trunkFlowBelow: boolean
  trunkWarnBelow: boolean
  selected: boolean
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  const running = isRunning(w)
  const waiting = w.pending.length > 0
  const activeRun = running && !waiting
  const failed = w.status === 'error'
  const status = rowStatus(w)
  const elapsed = useElapsed(activeRun, w.lastUserMessageAt || w.createdAt)
  const lineage = w.lineage
  const diff = lineage?.diffStat
  const label = lineage?.label || conversationTitle(w)
  const isWorktree = lineage?.isolation === 'worktree'
  const isReadOnly =
    lineage?.isolation === 'shared-readonly' || lineage?.role === 'reviewer' || lineage?.role === 'side'
  const canApply =
    isWorktree &&
    !running &&
    !lineage?.appliedAt &&
    !lineage?.worktreeRemoved &&
    ((diff?.files.length ?? 0) > 0 || (diff?.additions ?? 0) > 0)

  const open = () => {
    const view = useApp.getState().view
    if (!(view.kind === 'workspace' && view.agentId === parentId)) openAgent(parentId)
    openWorkerView(parentId, w.id)
  }

  return (
    <div
      className="relative flex items-center"
      data-testid="sidebar-worker-row"
      data-status={status}
      data-selected={selected || undefined}
    >
      <TreeConnector
        isLast={isLast}
        running={activeRun}
        waiting={waiting}
        failed={failed}
        trunkFlowBelow={trunkFlowBelow}
        trunkWarnBelow={trunkWarnBelow}
      />

      <div
        className={cn(
          'group flex h-[28px] min-w-0 flex-1 items-center rounded-md pr-1 transition-colors hover:bg-sidebar-accent/60',
          selected && 'bg-sidebar-accent',
        )}
      >
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              onClick={open}
              className="flex h-full min-w-0 flex-1 items-center gap-1.5 pl-1.5 text-left"
            >
              <Mark provider={w.provider} size={13} />
              <span
                className={cn(
                  'min-w-0 flex-1 truncate text-[12.5px]',
                  activeRun ? 'shimmer-text font-medium' : 'text-foreground/90',
                )}
              >
                {label}
              </span>
              {activeRun && elapsed ? (
                <span className="shrink-0 font-mono text-[10px] tabular-nums text-primary/80">{elapsed}</span>
              ) : canApply && diff ? (
                <span className="shrink-0 font-mono text-[10px] leading-none">
                  <span className="text-success">+{diff.additions}</span>
                  {diff.deletions > 0 && <span className="ml-0.5 text-destructive">−{diff.deletions}</span>}
                </span>
              ) : lineage?.appliedAt ? (
                <span className="shrink-0 text-[10px] text-success">✓</span>
              ) : isWorktree ? (
                <span className="inline-flex shrink-0 items-center text-muted-foreground/70" title="Worktree">
                  <GitBranch className="size-2.5" />
                </span>
              ) : isReadOnly ? (
                <span className="inline-flex shrink-0 items-center text-primary/70" title={t('Read-only')}>
                  <ShieldCheck className="size-2.5" />
                </span>
              ) : null}
            </button>
          </TooltipTrigger>
          <TooltipContent side="right" sideOffset={8} className="max-w-[260px] text-[11.5px]">
            <WorkerTooltipBody worker={w} label={label} activeRun={activeRun} elapsed={elapsed} />
          </TooltipContent>
        </Tooltip>

        {/* Hover quick actions + menu */}
        <div
          className={cn(
            'flex shrink-0 items-center overflow-hidden transition-opacity',
            menuOpen
              ? 'max-w-[80px] opacity-100'
              : 'max-w-0 opacity-0 group-focus-within:max-w-[80px] group-focus-within:opacity-100 group-hover:max-w-[80px] group-hover:opacity-100',
          )}
        >
          {canApply && (
            <button
              type="button"
              title={t('Apply changes')}
              aria-label={t('Apply changes')}
              onClick={() => void applyWorkerChanges(w, false)}
              className="flex size-5 items-center justify-center rounded text-success hover:bg-foreground/[0.08]"
            >
              <Check className="size-3" />
            </button>
          )}
          <DropdownMenu onOpenChange={setMenuOpen}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={t('More')}
                className="flex size-5 items-center justify-center rounded text-muted-foreground/80 hover:bg-foreground/[0.08]"
              >
                <Ellipsis className="size-3" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-44">
              {canApply && (
                <DropdownMenuItem onSelect={() => void applyWorkerChanges(w, false)}>
                  <Check className="size-3.5" />
                  {t('Apply changes')}
                </DropdownMenuItem>
              )}
              {running && (
                <DropdownMenuItem onSelect={() => stopAgent(w.id)}>
                  <Square className="size-3.5" />
                  {t('Stop')}
                </DropdownMenuItem>
              )}
              {(canApply || running) && <DropdownMenuSeparator />}
              <DropdownMenuItem variant="destructive" onSelect={() => void cleanupWorker(w.id, false)}>
                <Archive className="size-3.5" />
                {t('Archive worker')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        {/* Status mark (Spark when running, waving Hand when waiting, dot when unread/failed) */}
        {status !== 'idle' && (
          <span
            className={cn(
              'pointer-events-none flex shrink-0 items-center overflow-hidden transition-opacity group-focus-within:max-w-0 group-focus-within:opacity-0 group-hover:max-w-0 group-hover:opacity-0',
              menuOpen ? 'max-w-0 opacity-0' : 'max-w-[18px]',
            )}
          >
            <StatusMark status={status} className="mr-0.5" />
          </span>
        )}
      </div>
    </div>
  )
}
