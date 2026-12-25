import { ChevronLeft, ChevronRight, Columns2, LoaderCircle, Users } from 'lucide-react'
import { useEffect, useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { t, useZh } from '@/i18n'
import { type Subagent } from '@aries/core/conversation'
import { type Agent, isRunning, supervisedWorkersOf, type Workspace } from '@aries/core/model'
import {
  childDistinctBadge,
  childDotStatus,
  childKey,
  childOrigin,
  type ChildRef,
  formatChildName,
  indexUnifiedChildren,
  isChildRunning,
  isChildWaiting,
  nativeAsChild,
  resolvePanelSelectedChild,
  sameChildRef,
  type UnifiedChild,
  unifiedSiblingsForPanel,
  workerAsChild,
} from '@aries/core/subagents'
import { registerPanel } from '@/lib/registry'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useLayout } from '@/store/layout'
import { useSettings } from '@/store/settings'
import { useConversation } from '../conversation/store'
import { SubagentView } from '../conversation/SubagentView'
import { StatusDot } from '../StatusDot'
import { ChildDisplayTitle, ChildOriginBadge, ChildOriginMark, resolveChildFormatContext } from './ChildOrigin'
import { openChildView, openWorkersCompare, useOrchestration, WORKERS_PANEL_ID } from './store'
import { WorkerView } from './WorkerView'

const NO_SUBS: Subagent[] = []
const NO_WORKERS: Agent[] = []

function WorkersTabLabel() {
  useZh()
  const openWorker = useOrchestration((s) => s.openWorker)
  const openSub = useConversation((s) => s.openSub)
  const parentId = openSub?.parentId ?? openWorker?.parentId
  const worker = useApp((s) => (openWorker ? s.agents[openWorker.workerId] : undefined))
  const parent = useApp((s) => (parentId ? s.agents[parentId] : undefined))
  const providers = useApp((s) => s.providers)
  const nameFormat = useSettings((s) => s.subtaskNameFormat)
  const siblingWorkers = useApp(useShallow((s) => (parentId ? supervisedWorkersOf(s.agents, parentId) : NO_WORKERS)))
  const siblingSubs = useConversation((s) => (parentId ? (s.subagents[parentId] ?? NO_SUBS) : NO_SUBS))
  const sub = openSub ? siblingSubs.find((x) => x.id === openSub.id) : undefined
  const seqMap = useMemo(() => indexUnifiedChildren(siblingWorkers, siblingSubs), [siblingWorkers, siblingSubs])

  if (openSub && sub) {
    const activeRun = sub.status === 'running'
    const child = nativeAsChild(openSub.parentId, sub, parent?.provider ?? '', seqMap.get(`native:${sub.id}`))
    const label = formatChildName(resolveChildFormatContext(child, providers), nameFormat, t)
    return (
      <span className="inline-flex max-w-44 items-center gap-1.5 truncate">
        {activeRun && <LoaderCircle className="size-3 shrink-0 animate-spin text-primary" />}
        <span className="truncate">{label}</span>
      </span>
    )
  }
  if (!worker || worker.archived) return <>{t('Sub-agent')}</>
  const activeRun = isRunning(worker) && worker.pending.length === 0
  const child = workerAsChild(openWorker?.parentId ?? '', worker, seqMap.get(`worker:${worker.id}`))
  const label = formatChildName(resolveChildFormatContext(child, providers), nameFormat, t)
  return (
    <span className="inline-flex max-w-44 items-center gap-1.5 truncate">
      {activeRun && <LoaderCircle className="size-3 shrink-0 animate-spin text-primary" />}
      <span className="truncate">{label}</span>
    </span>
  )
}

function CompactSiblingSwitcher({
  parentId,
  parentProvider,
  siblings,
  selected,
  activeIdx,
  canCompare,
  onStep,
}: {
  parentId: string
  parentProvider?: string
  siblings: UnifiedChild[]
  selected: ChildRef
  activeIdx: number
  canCompare: boolean
  onStep: (delta: number) => void
}) {
  const nameFormat = useSettings((s) => s.subtaskNameFormat)
  if (siblings.length <= 1) return null
  return (
    <div className="flex shrink-0 items-center rounded-md border border-border/60 bg-background/60">
      <button
        type="button"
        onClick={() => onStep(-1)}
        title={`${t('Previous sub-agent')} (⌥[)`}
        aria-label={t('Previous sub-agent')}
        className="flex size-6 items-center justify-center rounded-l-md text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <ChevronLeft className="size-3.5" />
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            title={t('Sub-agents')}
            className="flex h-6 items-center px-1.5 text-[11px] font-medium text-muted-foreground tabular-nums hover:bg-accent hover:text-foreground"
          >
            {activeIdx + 1}/{siblings.length}
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" sideOffset={4} className="w-72 p-1">
          {siblings.map((c) => {
            const active = sameChildRef(selected, { kind: c.kind, parentId: c.parentId, id: c.id })
            const running = isChildRunning(c) && !isChildWaiting(c)
            const diff = c.kind === 'worker' ? c.worker.lineage?.diffStat : undefined
            const origin = childOrigin(c, parentProvider)
            const badge = childDistinctBadge(c, parentProvider, nameFormat)
            return (
              <DropdownMenuItem
                key={childKey(c)}
                onSelect={() => openChildView({ kind: c.kind, parentId: c.parentId, id: c.id })}
                className={cn('flex items-center gap-2 px-2 py-1.5 text-[12.5px]', active && 'bg-accent font-medium')}
              >
                <span className="flex size-3.5 shrink-0 items-center justify-center">
                  {running ? (
                    <LoaderCircle className="size-3 animate-spin text-primary" />
                  ) : (
                    <StatusDot status={childDotStatus(c)} />
                  )}
                </span>
                <ChildOriginMark origin={origin} provider={c.provider} size={13} />
                <ChildDisplayTitle child={c} className="flex-1" />
                <ChildOriginBadge badge={badge} />
                {diff && (diff.additions > 0 || diff.deletions > 0) && (
                  <span className="shrink-0 font-mono text-[10.5px] tabular-nums">
                    <span className="text-(--ok)">+{diff.additions}</span>
                    {diff.deletions > 0 && <span className="ml-0.5 text-(--danger)">−{diff.deletions}</span>}
                  </span>
                )}
              </DropdownMenuItem>
            )
          })}
          {canCompare && (
            <>
              <div className="my-1 h-px bg-border/60" />
              <DropdownMenuItem
                onSelect={() => openWorkersCompare(parentId)}
                data-testid="workers-panel-compare-btn"
                className="flex items-center gap-2 px-2 py-1.5 text-[12.5px]"
              >
                <Columns2 className="size-3.5 text-muted-foreground" />
                <span>{t('Compare workers')}</span>
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <button
        type="button"
        onClick={() => onStep(1)}
        title={`${t('Next sub-agent')} (⌥])`}
        aria-label={t('Next sub-agent')}
        className="flex size-6 items-center justify-center rounded-r-md text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <ChevronRight className="size-3.5" />
      </button>
    </div>
  )
}

function WorkersPanel({ workspace }: { workspace: Workspace }) {
  useZh()
  const openWorker = useOrchestration((s) => s.openWorker)
  const openSub = useConversation((s) => s.openSub)
  const { parentId, openSubMatches, openWorkerMatches } = useApp(
    useShallow((s) => {
      const matches = (pid: string | undefined): pid is string =>
        !!pid && s.agents[pid]?.workspaceId === workspace.id && !s.agents[pid]?.archived
      const subOk = !!openSub && matches(openSub.parentId)
      const workerOk = !!openWorker && matches(openWorker.parentId)
      const active = s.view.kind === 'workspace' ? s.view.agentId : undefined
      const pid = subOk ? openSub.parentId : workerOk ? openWorker.parentId : matches(active) ? active : undefined
      return { parentId: pid, openSubMatches: subOk, openWorkerMatches: workerOk }
    }),
  )
  const parent = useApp((s) => (parentId ? s.agents[parentId] : undefined))
  const allWorkers = useApp(useShallow((s) => (parentId ? supervisedWorkersOf(s.agents, parentId) : NO_WORKERS)))
  const allSubs = useConversation((s) => (parentId ? (s.subagents[parentId] ?? NO_SUBS) : NO_SUBS))

  const selected: ChildRef | null = useMemo(() => {
    if (!parentId) return null
    return resolvePanelSelectedChild(
      parentId,
      parent,
      allWorkers,
      allSubs,
      openWorkerMatches ? openWorker : null,
      openSubMatches ? openSub : null,
    )
  }, [parentId, parent, allWorkers, allSubs, openWorkerMatches, openWorker, openSubMatches, openSub])

  const siblings = useMemo(
    () => (parentId ? unifiedSiblingsForPanel(parentId, parent, allWorkers, allSubs, selected) : []),
    [parentId, parent, allWorkers, allSubs, selected],
  )

  const panelActive = useLayout((s) => s.explorerOpen && s.right === WORKERS_PANEL_ID)

  useEffect(() => {
    if (!panelActive || !selected || siblings.length <= 1) return
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.metaKey || e.ctrlKey) return
      const isPrev = e.code === 'BracketLeft' || e.key === '['
      const isNext = e.code === 'BracketRight' || e.key === ']'
      if (!isPrev && !isNext) return
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
      const idx = siblings.findIndex((c) => c.kind === selected.kind && c.id === selected.id)
      if (idx < 0) return
      e.preventDefault()
      const next = siblings[isPrev ? (idx - 1 + siblings.length) % siblings.length : (idx + 1) % siblings.length]
      if (next) openChildView({ kind: next.kind, parentId: next.parentId, id: next.id })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [panelActive, selected, siblings])

  if (!parentId || !selected) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-6 text-center text-muted-foreground">
        <Users className="size-6 opacity-45" />
        <p className="text-[13px]">{t('Sub-agent no longer exists')}</p>
      </div>
    )
  }

  const activeIdx = Math.max(
    0,
    siblings.findIndex((c) => sameChildRef(selected, { kind: c.kind, parentId: c.parentId, id: c.id })),
  )
  const stepSibling = (delta: number) => {
    if (siblings.length <= 1) return
    const next = siblings[(activeIdx + delta + siblings.length) % siblings.length]
    if (next) openChildView({ kind: next.kind, parentId: next.parentId, id: next.id })
  }

  const siblingNav = (
    <CompactSiblingSwitcher
      parentId={parentId}
      parentProvider={parent?.provider}
      siblings={siblings}
      selected={selected}
      activeIdx={activeIdx}
      canCompare={allWorkers.length >= 2}
      onStep={stepSibling}
    />
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="workers-panel">
      {selected.kind === 'worker' ? (
        <WorkerView
          key={`w:${selected.id}`}
          parentId={parentId}
          workerId={selected.id}
          embedded
          siblingNav={siblingNav}
        />
      ) : (
        <SubagentView key={`n:${selected.id}`} parentId={parentId} id={selected.id} embedded siblingNav={siblingNav} />
      )}
    </div>
  )
}

registerPanel({
  id: WORKERS_PANEL_ID,
  label: 'Sub-agent',
  icon: <Users />,
  placement: 'right',
  order: 5,
  ephemeral: true,
  tabLabel: WorkersTabLabel,
  component: WorkersPanel,
})
