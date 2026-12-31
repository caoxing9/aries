import { Archive, Check, ChevronDown, Ellipsis, Square, Trash2 } from 'lucide-react'
import { type CSSProperties, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
import { rowStatus } from '@aries/core/sidebar'
import {
  childKey,
  type ChildRef,
  isChildRunning,
  isChildWaiting,
  nativeAsChild,
  nativeOrigin,
  nativeSubagentSubtitle,
  selectSidebarTreeChildren,
  workerAsChild,
} from '@aries/core/subagents'
import { ChildDisplayTitle, ChildOriginMark, useFormattedChildName } from './ChildOrigin'
import { cn } from '@/lib/utils'
import { openAgent, stopAgent, useApp } from '@/store/app'
import { useSettings } from '@/store/settings'
import { Mark } from '../composer/marks'
import { cleanupSettledSubagents, deleteSubagent, stopBackground, useConversation } from '../conversation/store'
import { Spark, StatusMark } from '../shell/StatusMark'
import { useElapsed, workerActivitySummary } from './activity'
import { applyWorkerChanges, cleanupWorker, openSubagentView, openWorkerView, useOrchestration } from './store'

const NO_SUBS: Subagent[] = []
const TREE_ROW_HEIGHT = 28
const TREE_PEEK_PX = 10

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
        <ChevronDown className={cn('size-(--icon-sm) transition-transform duration-150', !expanded && '-rotate-90')} />
      </span>
    </button>
  )
}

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
        'mr-1.5 flex h-5 shrink-0 items-center gap-1 rounded px-1 text-2xs font-medium tabular-nums transition-opacity',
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
  const showCompleted = useSettings((s) => s.showCompletedSubtasks)
  const maxVisible = useSettings((s) => s.sidebarTreeMaxVisible)
  const sortOrder = useSettings((s) => s.subtaskSortOrder)
  const parentOpen = useApp((s) => s.view.kind === 'workspace' && s.view.agentId === parentId)
  const parent = useApp((s) => s.agents[parentId])
  const scrollRef = useRef<HTMLDivElement>(null)
  const [fade, setFade] = useState<{ top: boolean; bottom: boolean }>({ top: false, bottom: false })

  const selection = useMemo(() => {
    const selectedChild: ChildRef | null = parentOpen
      ? openSub
        ? { kind: 'native', parentId, id: openSub.id }
        : openWorker
          ? { kind: 'worker', parentId, id: openWorker.workerId }
          : null
      : null
    return selectSidebarTreeChildren(parentId, parent, workers, subagents, { showCompleted, selectedChild, sortOrder })
  }, [parentId, parent, workers, subagents, showCompleted, parentOpen, openSub, openWorker, sortOrder])
  const { visible } = selection
  const scrollable = visible.length > maxVisible

  const syncFade = useCallback(() => {
    const el = scrollRef.current
    if (!el || !scrollable) {
      setFade((prev) => (prev.top || prev.bottom ? { top: false, bottom: false } : prev))
      return
    }
    const top = el.scrollTop > 2
    const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 2
    setFade((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }))
  }, [scrollable])

  useEffect(() => {
    syncFade()
  }, [syncFade, visible.length, maxVisible])

  const activeChildKey = parentOpen
    ? openSub
      ? `native:${openSub.id}`
      : openWorker
        ? `worker:${openWorker.workerId}`
        : null
    : null
  useEffect(() => {
    if (!scrollable || !activeChildKey) return
    const selectedEl = scrollRef.current?.querySelector<HTMLElement>('[data-selected="true"]')
    selectedEl?.scrollIntoView({ block: 'nearest' })
  }, [scrollable, activeChildKey])

  if (!visible.length) return null

  let lastRunningIdx = -1
  let lastWaitingIdx = -1
  visible.forEach((child, i) => {
    if (isChildWaiting(child)) lastWaitingIdx = i
    else if (isChildRunning(child)) lastRunningIdx = i
  })

  const maskImage =
    scrollable && (fade.top || fade.bottom)
      ? fade.top && fade.bottom
        ? 'linear-gradient(to bottom, transparent, black 12px, black calc(100% - 16px), transparent)'
        : fade.bottom
          ? 'linear-gradient(to bottom, black calc(100% - 16px), transparent)'
          : 'linear-gradient(to bottom, transparent, black 12px, black)'
      : undefined
  const scrollStyle: CSSProperties | undefined = scrollable
    ? {
        maxHeight: maxVisible * TREE_ROW_HEIGHT + TREE_PEEK_PX + 2,
        ...(maskImage ? { maskImage, WebkitMaskImage: maskImage } : {}),
      }
    : undefined

  return (
    <div
      ref={scrollRef}
      onScroll={scrollable ? syncFade : undefined}
      style={scrollStyle}
      className={cn(
        'relative mx-2 -mt-[2px] mb-1.5 pt-[2px] pl-[28px]',
        scrollable && 'overflow-x-hidden overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
      )}
      data-testid="sidebar-worker-tree"
      data-scrollable={scrollable || undefined}
    >
      {visible.map((child, idx) =>
        child.kind === 'worker' ? (
          <SidebarWorkerRow
            key={childKey(child)}
            parentId={parentId}
            worker={child.worker}
            seq={child.seq}
            isFirst={idx === 0}
            isLast={idx === visible.length - 1}
            trunkFlowBelow={idx < lastRunningIdx}
            trunkWarnBelow={idx < lastWaitingIdx && idx >= lastRunningIdx}
            selected={parentOpen && openWorker?.workerId === child.worker.id}
          />
        ) : (
          <SidebarNativeSubagentRow
            key={childKey(child)}
            parentId={parentId}
            parentProvider={parent?.provider ?? ''}
            sub={child.subagent}
            seq={child.seq}
            isFirst={idx === 0}
            isLast={idx === visible.length - 1}
            trunkFlowBelow={idx < lastRunningIdx}
            trunkWarnBelow={idx < lastWaitingIdx && idx >= lastRunningIdx}
            selected={parentOpen && openSub?.id === child.subagent.id}
          />
        ),
      )}
    </div>
  )
}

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
  seq,
  isFirst,
  isLast,
  trunkFlowBelow,
  trunkWarnBelow,
  selected,
}: {
  parentId: string
  worker: Agent
  seq?: number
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
  const outcome = workerOutcome(w)
  const interrupted = outcome === 'interrupted'
  const failed = outcome === 'failed'
  const status = rowStatus(w)
  const lineage = w.lineage
  const diff = lineage?.diffStat
  const child = workerAsChild(parentId, w, seq)
  const label = useFormattedChildName({ child })
  const canApply = isWorkerActionableForApply(w)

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
          <Check className="size-(--icon-sm)" />
          {t('Apply changes')}
        </Item>
      )}
      {running && (
        <Item onSelect={() => stopAgent(w.id)}>
          <Square className="size-(--icon-sm)" />
          {t('Stop')}
        </Item>
      )}
      {(canApply || running) && <Sep />}
      <Item variant="destructive" onSelect={() => void cleanupWorker(w.id, false)}>
        <Archive className="size-(--icon-sm)" />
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
                    <Mark provider={w.provider} size={16} />
                  </span>
                  <ChildDisplayTitle
                    child={child}
                    className={cn(
                      'flex-1 text-sm transition-colors',
                      activeRun || selected
                        ? 'font-medium text-foreground'
                        : 'text-foreground/75 group-hover:text-foreground',
                    )}
                  />
                  {!activeRun && canApply && diff ? (
                    <span className="shrink-0 font-mono text-2xs leading-none tabular-nums">
                      <span className="text-success/85">+{diff.additions}</span>
                      {diff.deletions > 0 && <span className="ml-0.5 text-destructive/80">−{diff.deletions}</span>}
                    </span>
                  ) : !activeRun && lineage?.appliedAt ? (
                    <span className="shrink-0 text-2xs text-success/80">✓</span>
                  ) : null}
                </button>
              </TooltipTrigger>
              <TooltipContent side="right" sideOffset={8} className="max-w-[260px] text-xs">
                <WorkerTooltipBody worker={w} label={label} activeRun={activeRun} />
              </TooltipContent>
            </Tooltip>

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
                  <Check className="size-(--icon-xs)" />
                </button>
              )}
              <DropdownMenu onOpenChange={setMenuOpen}>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label={t('More')}
                    className="flex size-5 items-center justify-center rounded text-muted-foreground/80 hover:bg-foreground/[0.08]"
                  >
                    <Ellipsis className="size-(--icon-xs)" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-44">
                  {renderMenuItems(DropdownMenuItem, DropdownMenuSeparator)}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>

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
  parentProvider,
  sub,
  seq,
  isFirst,
  isLast,
  trunkFlowBelow,
  trunkWarnBelow,
  selected,
}: {
  parentId: string
  parentProvider: string
  sub: Subagent
  seq?: number
  isFirst: boolean
  isLast: boolean
  trunkFlowBelow: boolean
  trunkWarnBelow: boolean
  selected: boolean
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  const activeRun = sub.status === 'running'
  const failed = sub.status === 'failed'
  const settledCount = useConversation(
    (s) => (s.subagents[parentId] ?? NO_SUBS).filter((x) => x.status !== 'running').length,
  )
  const detail = nativeSubagentSubtitle(sub)
  const origin = nativeOrigin(sub)
  const child = nativeAsChild(parentId, sub, parentProvider, seq)
  const label = useFormattedChildName({ child })

  const open = () => {
    const view = useApp.getState().view
    if (!(view.kind === 'workspace' && view.agentId === parentId)) openAgent(parentId)
    openSubagentView(parentId, sub.id)
  }

  const hasMenu = !activeRun || !!sub.stopToken || settledCount > 1

  const renderMenuItems = (
    Item: typeof DropdownMenuItem | typeof ContextMenuItem,
    Sep: typeof DropdownMenuSeparator | typeof ContextMenuSeparator,
  ) => (
    <>
      {activeRun && sub.stopToken && (
        <Item onSelect={() => stopBackground(parentId, sub.id, sub.stopToken!)}>
          <Square className="size-(--icon-sm)" />
          {t('Stop')}
        </Item>
      )}
      {!activeRun && (
        <Item variant="destructive" onSelect={() => void deleteSubagent(parentId, sub.id)}>
          <Trash2 className="size-(--icon-sm)" />
          {t('Remove sub-agent')}
        </Item>
      )}
      {settledCount > 1 && (
        <>
          {(!activeRun || !!sub.stopToken) && <Sep />}
          <Item variant="destructive" onSelect={() => void cleanupSettledSubagents(parentId)}>
            <Archive className="size-(--icon-sm)" />
            {t('Clear completed')}
          </Item>
        </>
      )}
    </>
  )

  const rowBody = (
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
            <ChildOriginMark
              origin={origin}
              size={14}
              className={cn('transition-opacity', !selected && !activeRun && 'opacity-80 group-hover:opacity-100')}
            />
            <ChildDisplayTitle
              child={child}
              className={cn(
                'flex-1 text-sm transition-colors',
                activeRun || selected
                  ? 'font-medium text-foreground'
                  : 'text-foreground/75 group-hover:text-foreground',
              )}
            />
          </button>
        </TooltipTrigger>
        <TooltipContent side="right" sideOffset={8} className="max-w-[260px] text-xs">
          <div className="flex flex-col gap-0.5">
            <span className="font-medium">{label}</span>
            {detail && <span className="opacity-80">{detail}</span>}
          </div>
        </TooltipContent>
      </Tooltip>
      {hasMenu && (
        <div
          className={cn(
            'flex shrink-0 items-center overflow-hidden transition-opacity',
            menuOpen
              ? 'max-w-[40px] opacity-100'
              : 'max-w-0 opacity-0 group-has-focus-visible:max-w-[40px] group-has-focus-visible:opacity-100 group-hover:max-w-[40px] group-hover:opacity-100',
          )}
        >
          <DropdownMenu onOpenChange={setMenuOpen}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={t('More')}
                className="flex size-5 items-center justify-center rounded text-muted-foreground/80 hover:bg-foreground/[0.08]"
              >
                <Ellipsis className="size-(--icon-xs)" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-44">
              {renderMenuItems(DropdownMenuItem, DropdownMenuSeparator)}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
      {(activeRun || failed) && (
        <span
          className={cn(
            'pointer-events-none flex shrink-0 items-center overflow-hidden transition-opacity',
            hasMenu &&
              'group-has-focus-visible:max-w-0 group-has-focus-visible:opacity-0 group-hover:max-w-0 group-hover:opacity-0',
            hasMenu && (menuOpen ? 'max-w-0 opacity-0' : 'max-w-[18px]'),
          )}
        >
          <StatusMark status={activeRun ? 'running' : 'failed'} className="mr-0.5" />
        </span>
      )}
    </div>
  )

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
      {hasMenu ? (
        <ContextMenu>
          <ContextMenuTrigger asChild>{rowBody}</ContextMenuTrigger>
          <ContextMenuContent className="min-w-44">
            {renderMenuItems(ContextMenuItem, ContextMenuSeparator)}
          </ContextMenuContent>
        </ContextMenu>
      ) : (
        rowBody
      )}
    </div>
  )
}
