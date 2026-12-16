// Tree-view rendering of supervised orchestration child workers underneath
// their parent conversation in the sidebar (active when `orchestrationDisplay`
// is `'sidebar-tree'`), with icon-aligned SVG branch connectors, hover-only
// parent disclosure chevron, subtle visual hierarchy, and context-menu parity.

import { Archive, Check, ChevronDown, Ellipsis, Square } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { t } from '@/i18n'
import { type Subagent } from '@aries/core/conversation'
import { type Agent, isRunning, isWorkerActionableForApply, workerOutcome } from '@aries/core/model'
import { conversationTitle, rowStatus } from '@aries/core/sidebar'
import { nativeOrigin, nativeSubagentSubtitle } from '@aries/core/subagents'
import { ChildOriginMark } from './ChildOrigin'
import { cn } from '@/lib/utils'
import { openAgent, stopAgent, useApp } from '@/store/app'
import { Mark } from '../composer/marks'
import { stopBackground, useConversation } from '../conversation/store'
import { Spark, StatusMark } from '../shell/StatusMark'
import { useElapsed, workerActivitySummary } from './activity'
import { applyWorkerChanges, cleanupWorker, openSubagentView, openWorkerView, useOrchestration } from './store'

const NO_SUBS: Subagent[] = []

/** True when a worker is active, awaiting approval, or has genuinely actionable user-owned changes. */
export function workerNeedsAttentionInTree(w: Agent, parent?: Agent): boolean {
  if (isRunning(w) || w.pending.length > 0) return true
  return isWorkerActionableForApply(w, parent)
}

/**
 * Leading icon slot for a parent conversation with subtasks:
 * shows the provider mark cleanly at rest (zero chevron clutter), and smoothly
 * morphs into a clickable disclosure chevron centered over the tree trunk on row hover.
 */
export function SidebarTreeLeading({
  children,
  expanded,
  onToggle,
}: {
  children: ReactNode
  expanded: boolean
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      aria-label={expanded ? t('Collapse') : t('Expand')}
      aria-expanded={expanded}
      title={t('Subtasks')}
      data-testid="sidebar-tree-toggle"
      onClick={(e) => {
        e.stopPropagation()
        onToggle()
      }}
      className="relative mr-2 flex shrink-0 items-center justify-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      <span className="flex items-center group-has-focus-visible:opacity-0 group-hover:opacity-0">{children}</span>
      <span className="absolute top-1/2 left-[9px] hidden size-5 -translate-x-1/2 -translate-y-1/2 items-center justify-center text-muted-foreground group-has-focus-visible:flex group-hover:flex">
        <ChevronDown className={cn('size-3.5 transition-transform duration-150', !expanded && '-rotate-90')} />
      </span>
    </button>
  )
}

/** Quiet, borderless right-side count shown ONLY while a parent's subtask tree is collapsed. */
export function SidebarTreeCollapsedCount({
  count,
  runningCount = 0,
  waitingCount = 0,
  onExpand,
}: {
  count: number
  runningCount?: number
  waitingCount?: number
  onExpand: () => void
}) {
  return (
    <button
      type="button"
      aria-label={t('Subtasks')}
      title={t('Subtasks')}
      onClick={(e) => {
        e.stopPropagation()
        onExpand()
      }}
      className={cn(
        'mr-1.5 flex h-5 shrink-0 items-center gap-1 rounded px-1 text-[11px] font-medium tabular-nums transition-opacity',
        waitingCount > 0
          ? 'text-(--dot-warning)'
          : runningCount > 0
            ? 'text-primary'
            : 'text-muted-foreground/75 hover:text-foreground',
      )}
      data-testid="sidebar-tree-count"
      data-running={runningCount > 0 || undefined}
    >
      {waitingCount > 0 ? (
        <span className="size-1.5 rounded-full bg-(--dot-warning)" />
      ) : runningCount > 0 ? (
        <Spark size={10} />
      ) : null}
      <span>{count}</span>
    </button>
  )
}

/**
 * Indented tree branch listing ONLY active, pending-approval, genuinely actionable, or
 * currently inspected child agents (both supervised workers and provider-native sub-agents / Swarm).
 * Historical completed items stay out of the sidebar so navigation stays calm.
 */
export function SidebarWorkerTree({
  parentId,
  workers,
  subagents = NO_SUBS,
}: {
  parentId: string
  workers: Agent[]
  subagents?: Subagent[]
}) {
  const openWorker = useOrchestration((s) => (s.openWorker?.parentId === parentId ? s.openWorker : null))
  const openSub = useConversation((s) => (s.openSub?.parentId === parentId ? s.openSub : null))
  const parentOpen = useApp((s) => s.view.kind === 'workspace' && s.view.agentId === parentId)
  const parent = useApp((s) => s.agents[parentId])

  type Entry =
    | { kind: 'worker'; key: string; worker: Agent; running: boolean; waiting: boolean }
    | { kind: 'native'; key: string; sub: Subagent; running: boolean; waiting: false }

  const visible: Entry[] = [
    ...workers
      .filter(
        (w) =>
          isRunning(w) ||
          w.pending.length > 0 ||
          isWorkerActionableForApply(w, parent) ||
          (parentOpen && openWorker?.workerId === w.id),
      )
      .map((w): Entry => ({
        kind: 'worker',
        key: `w:${w.id}`,
        worker: w,
        running: isRunning(w) && w.pending.length === 0,
        waiting: w.pending.length > 0,
      })),
    ...subagents
      .filter((s) => s.status === 'running' || (parentOpen && openSub?.id === s.id))
      .map((s): Entry => ({
        kind: 'native',
        key: `s:${s.id}`,
        sub: s,
        running: s.status === 'running',
        waiting: false,
      })),
  ]
  if (!visible.length) return null

  // Index of the last running (or waiting) child so the vertical trunk flows continuously down to it.
  let lastRunningIdx = -1
  let lastWaitingIdx = -1
  visible.forEach((entry, i) => {
    if (entry.waiting) lastWaitingIdx = i
    else if (entry.running) lastRunningIdx = i
  })

  return (
    <div className="relative mx-2 mb-1.5 pl-[28px]" data-testid="sidebar-worker-tree">
      {visible.map((entry, idx) =>
        entry.kind === 'worker' ? (
          <SidebarWorkerRow
            key={entry.key}
            parentId={parentId}
            worker={entry.worker}
            isFirst={idx === 0}
            isLast={idx === visible.length - 1}
            trunkFlowBelow={idx < lastRunningIdx}
            trunkWarnBelow={idx < lastWaitingIdx && idx >= lastRunningIdx}
            selected={parentOpen && openWorker?.workerId === entry.worker.id}
          />
        ) : (
          <SidebarNativeSubagentRow
            key={entry.key}
            parentId={parentId}
            parentProvider={parent?.provider ?? ''}
            sub={entry.sub}
            isFirst={idx === 0}
            isLast={idx === visible.length - 1}
            trunkFlowBelow={idx < lastRunningIdx}
            trunkWarnBelow={idx < lastWaitingIdx && idx >= lastRunningIdx}
            selected={parentOpen && openSub?.id === entry.sub.id}
          />
        ),
      )}
    </div>
  )
}

/**
 * Vector tree branch anchored dead-center under the parent's leading 14px icon
 * (`15px` inside `mx-2`), with zero double-drawn alpha overlap between segments.
 */
function TreeConnector({
  isFirst,
  isLast,
  running,
  waiting,
  failed,
  selected,
  trunkFlowBelow,
  trunkWarnBelow,
}: {
  isFirst: boolean
  isLast: boolean
  running: boolean
  waiting: boolean
  failed: boolean
  selected: boolean
  trunkFlowBelow: boolean
  trunkWarnBelow: boolean
}) {
  const h = isFirst ? 30 : 28
  const midY = isFirst ? 16 : 14
  const bendY = midY - 6
  const curvePath = `M 1.5 0 V ${bendY} Q 1.5 ${midY} 7.5 ${midY} H 13`
  // Start lower continuation at `bendY` so translucent strokes never double-draw the shared upper stem.
  const lowerTrunkPath = `M 1.5 ${bendY} V ${h}`

  const neutralStroke = 'color-mix(in oklab, var(--foreground) 16%, transparent)'
  const branchStroke = waiting
    ? 'var(--dot-warning)'
    : running
      ? 'color-mix(in srgb, var(--primary) 36%, transparent)'
      : failed
        ? 'color-mix(in srgb, var(--dot-danger) 55%, transparent)'
        : selected
          ? 'color-mix(in oklab, var(--foreground) 30%, transparent)'
          : neutralStroke

  const lowerTrunkStroke = trunkFlowBelow
    ? 'color-mix(in srgb, var(--primary) 36%, transparent)'
    : trunkWarnBelow
      ? 'var(--dot-warning)'
      : neutralStroke

  return (
    <svg
      aria-hidden
      viewBox={`0 0 14 ${h}`}
      width="14"
      height={h}
      fill="none"
      className={cn(
        'pointer-events-none absolute left-[-12.5px] w-[14px] overflow-visible',
        isFirst ? '-top-[2px] h-[30px]' : 'top-0 h-[28px]',
      )}
    >
      {/* Lower vertical trunk continuing to siblings below */}
      {!isLast && (
        <path
          d={lowerTrunkPath}
          stroke={lowerTrunkStroke}
          strokeWidth={trunkFlowBelow || trunkWarnBelow ? 1.25 : 1}
          strokeLinecap="round"
        />
      )}
      {!isLast && trunkFlowBelow && (
        <path
          d={lowerTrunkPath}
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

/** Subscribes to live timeline activity and elapsed clock ONLY while the tooltip is open. */
function WorkerTooltipBody({ worker, label, activeRun }: { worker: Agent; label: string; activeRun: boolean }) {
  const elapsed = useElapsed(activeRun, worker.lastUserMessageAt || worker.createdAt)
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
  isFirst,
  isLast,
  trunkFlowBelow,
  trunkWarnBelow,
  selected,
}: {
  parentId: string
  worker: Agent
  isFirst: boolean
  isLast: boolean
  trunkFlowBelow: boolean
  trunkWarnBelow: boolean
  selected: boolean
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  const running = isRunning(w)
  const waiting = w.pending.length > 0
  const activeRun = running && !waiting
  const parent = useApp((s) => s.agents[parentId])
  const outcome = workerOutcome(w)
  const interrupted = outcome === 'interrupted'
  const failed = outcome === 'failed'
  const status = rowStatus(w)
  const lineage = w.lineage
  const diff = lineage?.diffStat
  const label = lineage?.label || conversationTitle(w)
  const canApply = isWorkerActionableForApply(w, parent)

  const open = () => {
    const view = useApp.getState().view
    if (!(view.kind === 'workspace' && view.agentId === parentId)) openAgent(parentId)
    openWorkerView(parentId, w.id)
  }

  const renderMenuItems = (
    Item: typeof DropdownMenuItem | typeof ContextMenuItem,
    Sep: typeof DropdownMenuSeparator | typeof ContextMenuSeparator,
  ) => (
    <>
      {canApply && (
        <Item onSelect={() => void applyWorkerChanges(w, false)}>
          <Check className="size-3.5" />
          {t('Apply changes')}
        </Item>
      )}
      {running && (
        <Item onSelect={() => stopAgent(w.id)}>
          <Square className="size-3.5" />
          {t('Stop')}
        </Item>
      )}
      {(canApply || running) && <Sep />}
      <Item variant="destructive" onSelect={() => void cleanupWorker(w.id, false)}>
        <Archive className="size-3.5" />
        {t('Archive worker')}
      </Item>
    </>
  )

  return (
    <div
      className="relative flex items-center"
      data-testid="sidebar-worker-row"
      data-status={status}
      data-selected={selected || undefined}
    >
      <TreeConnector
        isFirst={isFirst}
        isLast={isLast}
        running={activeRun}
        waiting={waiting || interrupted}
        failed={failed}
        selected={selected}
        trunkFlowBelow={trunkFlowBelow}
        trunkWarnBelow={trunkWarnBelow}
      />

      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            className={cn(
              'group flex h-[28px] min-w-0 flex-1 items-center rounded-lg pr-1.5 transition-colors hover:bg-sidebar-accent/60 data-[state=open]:bg-sidebar-accent/60',
              selected && 'bg-sidebar-accent',
            )}
          >
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={open}
                  className="flex h-full min-w-0 flex-1 items-center gap-1.5 pl-2 pr-1 text-left"
                >
                  <span
                    className={cn(
                      'shrink-0 transition-opacity',
                      !selected && !activeRun && 'opacity-85 group-hover:opacity-100',
                    )}
                  >
                    <Mark provider={w.provider} size={15} />
                  </span>
                  <span
                    className={cn(
                      'min-w-0 flex-1 truncate text-[12.5px] transition-colors',
                      activeRun
                        ? 'light-sweep-text font-medium'
                        : selected
                          ? 'font-medium text-foreground'
                          : 'text-foreground/75 group-hover:text-foreground',
                    )}
                  >
                    {label}
                  </span>
                  {!activeRun && canApply && diff ? (
                    <span className="shrink-0 font-mono text-[10.5px] leading-none tabular-nums">
                      <span className="text-success/85">+{diff.additions}</span>
                      {diff.deletions > 0 && <span className="ml-0.5 text-destructive/80">−{diff.deletions}</span>}
                    </span>
                  ) : !activeRun && lineage?.appliedAt ? (
                    <span className="shrink-0 text-[10.5px] text-success/80">✓</span>
                  ) : null}
                </button>
              </TooltipTrigger>
              <TooltipContent side="right" sideOffset={8} className="max-w-[260px] text-[11.5px]">
                <WorkerTooltipBody worker={w} label={label} activeRun={activeRun} />
              </TooltipContent>
            </Tooltip>

            {/* Hover quick actions + menu */}
            <div
              className={cn(
                'flex shrink-0 items-center overflow-hidden transition-opacity',
                menuOpen
                  ? 'max-w-[80px] opacity-100'
                  : 'max-w-0 opacity-0 group-has-focus-visible:max-w-[80px] group-has-focus-visible:opacity-100 group-hover:max-w-[80px] group-hover:opacity-100',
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
                  {renderMenuItems(DropdownMenuItem, DropdownMenuSeparator)}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>

            {/* Status mark (Spark when running, waving Hand when waiting, dot when unread/failed) */}
            {status !== 'idle' && (
              <span
                className={cn(
                  'pointer-events-none flex shrink-0 items-center overflow-hidden transition-opacity group-has-focus-visible:max-w-0 group-has-focus-visible:opacity-0 group-hover:max-w-0 group-hover:opacity-0',
                  menuOpen ? 'max-w-0 opacity-0' : 'max-w-[18px]',
                )}
              >
                <StatusMark status={status} className="mr-0.5" />
              </span>
            )}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="min-w-44">
          {renderMenuItems(ContextMenuItem, ContextMenuSeparator)}
        </ContextMenuContent>
      </ContextMenu>
    </div>
  )
}

function SidebarNativeSubagentRow({
  parentId,
  parentProvider: _parentProvider,
  sub,
  isFirst,
  isLast,
  trunkFlowBelow,
  trunkWarnBelow,
  selected,
}: {
  parentId: string
  parentProvider: string
  sub: Subagent
  isFirst: boolean
  isLast: boolean
  trunkFlowBelow: boolean
  trunkWarnBelow: boolean
  selected: boolean
}) {
  const activeRun = sub.status === 'running'
  const failed = sub.status === 'failed'
  const detail = nativeSubagentSubtitle(sub)
  const origin = nativeOrigin(sub)

  const open = () => {
    const view = useApp.getState().view
    if (!(view.kind === 'workspace' && view.agentId === parentId)) openAgent(parentId)
    openSubagentView(parentId, sub.id)
  }

  return (
    <div
      className="relative flex items-center"
      data-testid="sidebar-worker-row"
      data-status={activeRun ? 'running' : failed ? 'failed' : 'idle'}
      data-selected={selected || undefined}
    >
      <TreeConnector
        isFirst={isFirst}
        isLast={isLast}
        running={activeRun}
        waiting={false}
        failed={failed}
        selected={selected}
        trunkFlowBelow={trunkFlowBelow}
        trunkWarnBelow={trunkWarnBelow}
      />
      <div
        className={cn(
          'group flex h-[28px] min-w-0 flex-1 items-center rounded-lg pr-1.5 transition-colors hover:bg-sidebar-accent/60',
          selected && 'bg-sidebar-accent',
        )}
      >
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              onClick={open}
              className="flex h-full min-w-0 flex-1 items-center gap-1.5 pl-2 pr-1 text-left"
            >
              <ChildOriginMark
                origin={origin}
                size={14}
                className={cn('transition-opacity', !selected && !activeRun && 'opacity-80 group-hover:opacity-100')}
              />
              <span
                className={cn(
                  'min-w-0 flex-1 truncate text-[12.5px] transition-colors',
                  activeRun
                    ? 'light-sweep-text font-medium'
                    : selected
                      ? 'font-medium text-foreground'
                      : 'text-foreground/75 group-hover:text-foreground',
                )}
              >
                {sub.title}
              </span>
            </button>
          </TooltipTrigger>
          <TooltipContent side="right" sideOffset={8} className="max-w-[260px] text-[11.5px]">
            <div className="flex flex-col gap-0.5">
              <span className="font-medium">{sub.title}</span>
              <span className="opacity-80">
                {origin.badge ? t(origin.badge) : t('Native')}
                {detail ? ` · ${detail}` : ''}
              </span>
            </div>
          </TooltipContent>
        </Tooltip>
        {activeRun && sub.stopToken && (
          <button
            type="button"
            title={t('Stop sub-agent')}
            aria-label={t('Stop sub-agent')}
            onClick={() => stopBackground(parentId, sub.id, sub.stopToken!)}
            className="hidden size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-foreground/[0.08] hover:text-(--danger) group-hover:flex"
          >
            <Square className="size-2.5 fill-current" />
          </button>
        )}
        {activeRun && (
          <span className="pointer-events-none flex shrink-0 items-center overflow-hidden transition-opacity group-hover:max-w-0 group-hover:opacity-0">
            <StatusMark status="running" className="mr-0.5" />
          </span>
        )}
      </div>
    </div>
  )
}
