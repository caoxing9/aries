import { AlertTriangle, ChevronDown, ChevronRight, XCircle } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { t, tf } from '@/i18n'
import type { Agent, Permission } from '@aries/core/model'
import { conversationTitle } from '@aries/core/sidebar'
import {
  childKey,
  childOrigin,
  childOutcome,
  isChildRunning,
  isChildWaiting,
  nativeSubagentSubtitle,
  type UnifiedChild,
} from '@aries/core/subagents'
import { runTime } from '@aries/core/text'
import { cn } from '@/lib/utils'
import { answerPermission, useApp } from '@/store/app'
import { openChildView, useOrchestration } from '../../orchestration'
import { subscribeTick, useElapsed, workerActivitySummary } from '../../orchestration/activity'
import { ChildDisplayTitle, ChildOriginMark } from '../../orchestration/ChildOrigin'
import { setFold } from '../../timeline/store'
import { useConversation } from '../store'
import { CalmDot, DockProgressRing } from './DockProgressRing'
import type { CommandDockModel } from './useCommandDockModel'

const FANOUT_PREVIEW = 4
const MAX_FIRST_SEEN = 200
const subFirstSeen = new Map<string, number>()

function recordSubFirstSeen(key: string, now: number): number {
  const existing = subFirstSeen.get(key)
  if (existing !== undefined) return existing
  subFirstSeen.set(key, now)
  if (subFirstSeen.size > MAX_FIRST_SEEN) {
    const oldest = subFirstSeen.keys().next().value
    if (oldest !== undefined) subFirstSeen.delete(oldest)
  }
  return now
}

function resolvePermissionActions(permission: Permission): { allowActionId?: string; denyActionId?: string } {
  const allow = permission.actions.find((a) => a.allow)
  const deny = permission.actions.find((a) => !a.allow)
  return {
    allowActionId: allow?.id || undefined,
    denyActionId: deny?.id || undefined,
  }
}

function LiveChildRow({
  child,
  parent,
  waitingOnWorkers,
  single = false,
}: {
  child: UnifiedChild
  parent: Agent
  waitingOnWorkers: boolean
  single?: boolean
}) {
  const worker = child.kind === 'worker' ? child.worker : undefined
  const sub = child.kind === 'native' ? child.subagent : undefined
  const running = isChildRunning(child)
  const waiting = isChildWaiting(child)
  const outcome = childOutcome(child)
  const origin = childOrigin(child, parent.provider)
  const diff = worker?.lineage?.diffStat
  const hasDiff = !!diff && (diff.additions > 0 || diff.deletions > 0)

  const openWorker = useOrchestration((s) => s.openWorker)
  const openSub = useConversation((s) => s.openSub)
  const selected =
    child.kind === 'worker'
      ? openWorker?.parentId === parent.id && openWorker.workerId === child.id
      : openSub?.parentId === parent.id && openSub.id === child.id

  const subSeenKey = sub ? `${parent.id}:${sub.id}` : ''
  const now = Date.now()
  const subStartedAt = sub && running ? recordSubFirstSeen(subSeenKey, now) : undefined
  useEffect(() => {
    if (sub && !running) subFirstSeen.delete(subSeenKey)
  }, [sub, running, subSeenKey])
  const [, tick] = useState(0)
  useEffect(() => {
    if (!running || !sub) return
    return subscribeTick(() => tick((n) => n + 1))
  }, [running, sub])

  const workerElapsed = useElapsed(
    running && !waiting && !!worker,
    worker ? worker.lastUserMessageAt || worker.createdAt : undefined,
  )
  const subElapsed =
    running && subStartedAt !== undefined ? runTime(Math.max(1, Math.floor((Date.now() - subStartedAt) / 1000))) : ''
  const elapsed = worker ? workerElapsed : subElapsed

  const activityCache = useRef<{ worker: Agent | undefined; items: unknown; result: string }>({
    worker: undefined,
    items: undefined,
    result: '',
  })
  const selectActivity = useCallback(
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
  const workerActivity = useApp(selectActivity)
  const activity = waiting
    ? worker?.pending[0]?.description || t('Waiting approval')
    : running && worker
      ? workerActivity
      : worker && (outcome === 'failed' || outcome === 'interrupted')
        ? workerActivity !== t('Failed') && workerActivity !== t('Interrupted')
          ? workerActivity
          : ''
        : sub
          ? nativeSubagentSubtitle(sub)
          : ''

  let rightTag: React.ReactNode = null
  if (waiting) rightTag = <span className="font-medium text-(--warn)">{t('Waiting approval')}</span>
  else if (outcome === 'failed') rightTag = <span className="font-medium text-(--danger)">{t('Failed')}</span>
  else if (outcome === 'interrupted') rightTag = <span className="font-medium text-(--warn)">{t('Interrupted')}</span>
  else if (outcome === 'canceled') rightTag = <span>{t('Stopped')}</span>
  else if (running && elapsed) rightTag = <span>{elapsed}</span>
  else if (outcome === 'completed') rightTag = <span>{t('Finished')}</span>

  return (
    <button
      type="button"
      data-testid="inflow-child-row"
      onClick={() => openChildView({ kind: child.kind, parentId: child.parentId, id: child.id })}
      className={cn(
        'flex min-h-[34px] w-full items-center gap-2 rounded-[9px] px-2.5 py-1 text-left transition-colors hover:bg-(--hl)',
        selected && 'bg-(--hl)',
        waiting && 'bg-(--dot-warn)/[0.07]',
      )}
    >
      <ChildOriginMark origin={origin} provider={child.provider} size={13} />
      <ChildDisplayTitle
        child={child}
        className={cn(
          'max-w-[260px] shrink-0 text-[12.5px] font-medium',
          single && waitingOnWorkers ? 'light-sweep-text' : 'text-foreground',
        )}
      />
      <span
        className={cn(
          'min-w-0 flex-1 truncate text-[12px]',
          waiting ? 'font-medium text-(--warn)' : 'text-(--fg-faint)',
        )}
        title={activity}
      >
        {activity}
      </span>
      <span className="flex shrink-0 items-center gap-2 text-[11.5px] text-(--fg-faint) tabular-nums">
        {hasDiff && diff && (
          <span className="font-mono text-[11px]">
            {diff.additions > 0 && <span className="text-(--ok)">+{diff.additions}</span>}
            {diff.deletions > 0 && <span className="ml-1 text-(--danger)">−{diff.deletions}</span>}
          </span>
        )}
        {rightTag}
        <ChevronRight className="size-3.5 text-(--fg-faint)" />
      </span>
    </button>
  )
}

function CollapsibleBody({ open, children }: { open: boolean; children: React.ReactNode }) {
  const [mounted, setMounted] = useState(open)
  const [expanded, setExpanded] = useState(open)

  useEffect(() => {
    if (open) {
      setMounted(true)
      let inner = 0
      const outer = requestAnimationFrame(() => {
        inner = requestAnimationFrame(() => setExpanded(true))
      })
      return () => {
        cancelAnimationFrame(outer)
        if (inner) cancelAnimationFrame(inner)
      }
    }
    setExpanded(false)
    const timer = setTimeout(() => setMounted(false), 210)
    return () => clearTimeout(timer)
  }, [open])

  if (!mounted) return null

  return (
    <div
      aria-hidden={!open}
      onTransitionEnd={(e) => {
        if (!open && e.target === e.currentTarget && e.propertyName === 'grid-template-rows') {
          setMounted(false)
        }
      }}
      className={cn(
        'grid transition-[grid-template-rows,opacity] duration-180 ease-out',
        expanded ? 'grid-rows-[1fr] opacity-100' : 'pointer-events-none grid-rows-[0fr] opacity-0',
      )}
    >
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  )
}

export function LiveSubagentBatchCard({ agent, model }: { agent: Agent; model: CommandDockModel }) {
  const { dock, phase, waveKey, inlineWorkerApproval } = model
  const [collapsed, setCollapsed] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const waitingElapsed = useElapsed(dock.waitingOnWorkers, agent.lastUserMessageAt || agent.updatedAt)

  useEffect(() => {
    setCollapsed(false)
    setShowAll(false)
  }, [agent.id, waveKey])

  if (dock.totalActiveCount === 0 && !dock.waitingOnWorkers) return null

  if (dock.crownMode === 'single' && dock.active[0] && !inlineWorkerApproval) {
    return (
      <div
        className="px-6 pt-1 pb-2"
        data-find-skip=""
        data-testid="subagent-batch-card"
        data-phase={phase}
        data-waiting={dock.waitingOnWorkers || undefined}
      >
        <div className="overflow-hidden rounded-[14px] border border-border bg-card p-1 shadow-2xs">
          <LiveChildRow child={dock.active[0]} parent={agent} waitingOnWorkers={dock.waitingOnWorkers} single />
        </div>
      </div>
    )
  }

  const waitingCount = dock.runningCount + dock.waitingCount || agent.waitingOnWorkers || 1
  if (dock.totalActiveCount === 0 && dock.waitingOnWorkers) {
    return (
      <div
        className="px-6 pt-1 pb-2"
        data-find-skip=""
        data-testid="subagent-batch-card"
        data-phase={phase}
        data-waiting={dock.waitingOnWorkers || undefined}
      >
        <div className="flex h-9 items-center gap-2 rounded-[14px] border border-border bg-card px-3 text-[12.5px] shadow-2xs">
          <CalmDot tone="active" />
          <span className="light-sweep-text font-medium">
            {tf(waitingCount === 1 ? 'Waiting on {} sub-agent' : 'Waiting on {} sub-agents', waitingCount)}
          </span>
          <span className="flex-1" />
          {waitingElapsed && <span className="text-[11.5px] text-(--fg-faint) tabular-nums">{waitingElapsed}</span>}
        </div>
      </div>
    )
  }

  const isFanout = dock.crownMode === 'fanout'
  const visibleRows = isFanout && !showAll ? dock.active.slice(0, FANOUT_PREVIEW) : dock.active
  const hiddenCount = dock.active.length - visibleRows.length

  let failedCount = 0
  let interruptedCount = 0
  for (const c of dock.active) {
    const out = childOutcome(c)
    if (out === 'failed') failedCount++
    else if (out === 'interrupted') interruptedCount++
  }

  const leading = isFanout ? (
    <DockProgressRing done={dock.doneInActiveCount} total={dock.totalActiveCount} />
  ) : (
    <span className="inline-flex shrink-0 items-center">
      {dock.active.slice(0, 3).map((c, idx) => (
        <span
          key={childKey(c)}
          className={cn(
            'inline-flex size-[19px] items-center justify-center rounded-full border-[1.5px] border-card bg-card ring-1 ring-border',
            idx > 0 && '-ml-1.5',
          )}
        >
          <ChildOriginMark origin={childOrigin(c, agent.provider)} provider={c.provider} size={11.5} />
        </span>
      ))}
    </span>
  )

  const synthesizing = phase === 'synthesizing'
  const activeCount = dock.runningCount + dock.waitingCount
  const primaryText = dock.waitingOnWorkers
    ? tf(waitingCount === 1 ? 'Waiting on {} sub-agent' : 'Waiting on {} sub-agents', waitingCount)
    : synthesizing || activeCount === 0
      ? tf('Sub-agents · {} done', dock.totalActiveCount)
      : tf('Sub-agents · {} running', activeCount)

  const detailParts: string[] = []
  if (isFanout && !synthesizing) detailParts.push(tf('{}/{} done', dock.doneInActiveCount, dock.totalActiveCount))
  if (failedCount > 0) detailParts.push(tf('{} failed', failedCount))
  if (interruptedCount > 0) detailParts.push(tf('{} interrupted', interruptedCount))
  const detailText = detailParts.join(' · ')

  return (
    <div
      className="px-6 pt-1 pb-2"
      data-find-skip=""
      data-testid="subagent-batch-card"
      data-phase={phase}
      data-waiting={dock.waitingOnWorkers || undefined}
    >
      <div className="overflow-hidden rounded-[14px] border border-border bg-card shadow-2xs">
        <button
          type="button"
          data-testid="subagent-batch-toggle"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((v) => !v)}
          className={cn(
            'flex h-9 w-full items-center gap-2 border-b bg-secondary/40 px-3 text-left text-[12.5px] outline-none transition-colors duration-200 hover:bg-secondary/60',
            collapsed && !inlineWorkerApproval ? 'border-transparent' : 'border-border/65',
          )}
        >
          {leading}
          {failedCount > 0 && <XCircle className="size-3.5 shrink-0 text-(--danger)" />}
          {failedCount === 0 && interruptedCount > 0 && <AlertTriangle className="size-3.5 shrink-0 text-(--warn)" />}
          <span className={cn('shrink-0 font-medium', dock.waitingOnWorkers ? 'light-sweep-text' : 'text-foreground')}>
            {primaryText}
          </span>
          {detailText && <span className="min-w-0 flex-1 truncate text-muted-foreground">{detailText}</span>}
          {!detailText && <span className="flex-1" />}
          {dock.waitingOnWorkers && waitingElapsed && (
            <span className="shrink-0 text-[11.5px] text-(--fg-faint) tabular-nums">{waitingElapsed}</span>
          )}
          <ChevronDown
            className={cn(
              'size-3.5 shrink-0 text-(--fg-faint) transition-transform duration-200 ease-out',
              !collapsed && 'rotate-180',
            )}
          />
        </button>

        {inlineWorkerApproval && (
          <div className={cn('px-1.5 pt-1.5', collapsed && 'pb-1.5')}>
            <InlineApprovalRow
              parentId={agent.id}
              worker={inlineWorkerApproval.worker}
              permission={inlineWorkerApproval.permission}
            />
          </div>
        )}

        <CollapsibleBody open={!collapsed}>
          <div className="space-y-0.5 p-1.5">
            {visibleRows.map((child) => (
              <LiveChildRow
                key={childKey(child)}
                child={child}
                parent={agent}
                waitingOnWorkers={dock.waitingOnWorkers}
              />
            ))}
            {isFanout && (
              <button
                type="button"
                data-testid="subagent-batch-expand-all"
                onClick={() => setShowAll((v) => !v)}
                className="flex h-7 w-full items-center gap-1.5 rounded-lg px-2.5 text-left text-[12px] text-muted-foreground transition-colors hover:bg-(--hl) hover:text-foreground"
              >
                <ChevronDown
                  className={cn(
                    'size-3.5 text-(--fg-faint) transition-transform duration-200 ease-out',
                    showAll && 'rotate-180',
                  )}
                />
                <span>{showAll ? t('Show fewer') : tf('Show {} more sub-agents', hiddenCount)}</span>
              </button>
            )}
          </div>
        </CollapsibleBody>
      </div>
    </div>
  )
}

function InlineApprovalRow({
  parentId,
  worker,
  permission,
}: {
  parentId: string
  worker: Agent
  permission: Permission
}) {
  const label = worker.lineage?.label || conversationTitle(worker)
  const { allowActionId, denyActionId } = resolvePermissionActions(permission)
  return (
    <div
      data-testid="dock-approval-strip"
      className="mx-0.5 mb-1 flex items-center gap-2 rounded-[10px] border border-(--dot-warn)/25 bg-(--dot-warn)/[0.085] px-2.5 py-1.5 text-[12.5px]"
    >
      <CalmDot tone="warn" />
      <div className="flex min-w-0 flex-1 items-baseline gap-2 overflow-hidden">
        <span className="shrink-0 font-medium text-foreground">{tf('{} needs approval', label)}</span>
        {permission.description && (
          <span
            className="min-w-0 truncate font-mono text-[11.5px] text-muted-foreground"
            title={permission.description}
          >
            {permission.description}
          </span>
        )}
      </div>
      <button
        type="button"
        onClick={() => openChildView({ kind: 'worker', parentId, id: worker.id })}
        className="h-6 shrink-0 rounded-[7px] border border-border bg-card px-2 text-[11.5px] font-medium text-foreground hover:bg-secondary"
      >
        {t('Inspect')}
      </button>
      <button
        type="button"
        onClick={() => answerPermission(worker.id, permission.id, false, { actionId: denyActionId })}
        className="h-6 shrink-0 rounded-[7px] border border-border bg-card px-2 text-[11.5px] font-medium text-foreground hover:bg-secondary"
      >
        {t('Deny')}
      </button>
      <button
        type="button"
        onClick={() => answerPermission(worker.id, permission.id, true, { actionId: allowActionId })}
        className="h-6 shrink-0 rounded-[7px] bg-foreground px-2.5 text-[11.5px] font-medium text-background hover:opacity-90"
      >
        {t('Allow')}
      </button>
    </div>
  )
}

export interface SettledBatchEntry {
  key: string
  status: 'completed' | 'failed' | 'interrupted' | 'canceled'
  title: string
  titleNode: React.ReactNode
  originNode: React.ReactNode
  avatarNode?: React.ReactNode
  detail?: string
  additions?: number
  deletions?: number
  onOpen?: () => void
}

function SettledEntryRow({ entry }: { entry: SettledBatchEntry }) {
  const statusLabel =
    entry.status === 'failed'
      ? t('Failed')
      : entry.status === 'interrupted'
        ? t('Interrupted')
        : entry.status === 'canceled'
          ? t('Stopped')
          : t('Finished')
  const inner = (
    <>
      {entry.originNode}
      <span className="max-w-[260px] shrink-0 truncate text-[12.5px] font-medium text-foreground">
        {entry.titleNode}
      </span>
      {entry.detail && (
        <span
          className={cn(
            'min-w-0 flex-1 truncate text-[12px]',
            entry.status === 'failed'
              ? 'text-(--danger)/85'
              : entry.status === 'interrupted'
                ? 'text-(--warn)'
                : 'text-(--fg-faint)',
          )}
          title={entry.detail}
        >
          {entry.detail}
        </span>
      )}
      {!entry.detail && <span className="flex-1" />}
      <span className="flex shrink-0 items-center gap-2 text-[11.5px] text-(--fg-faint) tabular-nums">
        {((entry.additions ?? 0) > 0 || (entry.deletions ?? 0) > 0) && (
          <span className="font-mono text-[11px]">
            {(entry.additions ?? 0) > 0 && <span className="text-(--ok)">+{entry.additions}</span>}
            {(entry.deletions ?? 0) > 0 && <span className="ml-1 text-(--danger)">−{entry.deletions}</span>}
          </span>
        )}
        <span
          className={cn(
            entry.status === 'failed' && 'font-medium text-(--danger)',
            entry.status === 'interrupted' && 'font-medium text-(--warn)',
          )}
        >
          {statusLabel}
        </span>
        {entry.onOpen && <ChevronRight className="size-3.5 text-(--fg-faint)" />}
      </span>
    </>
  )
  const cls = 'flex min-h-[34px] w-full items-center gap-2 rounded-[9px] px-2.5 py-1 text-left transition-colors'
  return entry.onOpen ? (
    <button type="button" data-testid="settled-child-row" onClick={entry.onOpen} className={cn(cls, 'hover:bg-(--hl)')}>
      {inner}
    </button>
  ) : (
    <div data-testid="settled-child-row" className={cls}>
      {inner}
    </div>
  )
}

export function SettledSubagentBatchCard({
  agentId,
  foldId,
  open,
  entries,
  testId = 'orchestration-run-row',
}: {
  agentId: string
  foldId: string
  open: boolean
  entries: SettledBatchEntry[]
  testId?: string
}) {
  const [showAll, setShowAll] = useState(false)

  useEffect(() => {
    setShowAll(false)
  }, [agentId, foldId])

  if (!entries.length) return null

  if (entries.length === 1) {
    return (
      <div className="my-1.5" data-find-skip="" data-testid={testId} data-mode="single">
        <div className="overflow-hidden rounded-[14px] border border-border bg-card p-1 shadow-2xs">
          <SettledEntryRow entry={entries[0]} />
        </div>
      </div>
    )
  }

  let failedCount = 0
  let interruptedCount = 0
  for (const e of entries) {
    if (e.status === 'failed') failedCount++
    else if (e.status === 'interrupted') interruptedCount++
  }

  const isFanout = entries.length >= 5
  const visibleEntries = isFanout && !showAll ? entries.slice(0, FANOUT_PREVIEW) : entries
  const hiddenCount = entries.length - visibleEntries.length

  const heading = tf('Sub-agents · {} done', entries.length)
  const statusParts: string[] = []
  if (failedCount > 0) statusParts.push(tf('{} failed', failedCount))
  if (interruptedCount > 0) statusParts.push(tf('{} interrupted', interruptedCount))
  const statusSummary = statusParts.join(' · ')

  return (
    <div
      className="my-1.5"
      data-find-skip=""
      data-testid={testId}
      data-mode={isFanout ? 'fanout' : 'group'}
      data-open={open || undefined}
    >
      <div className="overflow-hidden rounded-[14px] border border-border bg-card shadow-2xs">
        <button
          type="button"
          data-testid="subagent-batch-toggle"
          aria-expanded={open}
          onClick={() => setFold(agentId, foldId, !open)}
          className={cn(
            'flex h-9 w-full items-center gap-2 border-b bg-secondary/40 px-3 text-left text-[12.5px] outline-none transition-colors duration-200 hover:bg-secondary/60',
            open ? 'border-border/65' : 'border-transparent',
          )}
        >
          <span className="inline-flex shrink-0 items-center">
            {entries.slice(0, 3).map((e, idx) => (
              <span
                key={e.key}
                className={cn(
                  'inline-flex size-[19px] items-center justify-center rounded-full border-[1.5px] border-card bg-card ring-1 ring-border',
                  idx > 0 && '-ml-1.5',
                )}
              >
                {e.avatarNode ?? e.originNode}
              </span>
            ))}
          </span>
          {failedCount > 0 && <XCircle className="size-3.5 shrink-0 text-(--danger)" />}
          {failedCount === 0 && interruptedCount > 0 && <AlertTriangle className="size-3.5 shrink-0 text-(--warn)" />}
          <span className="shrink-0 font-medium text-foreground/90">{heading}</span>
          {statusSummary && <span className="min-w-0 flex-1 truncate text-muted-foreground">{statusSummary}</span>}
          {!statusSummary && <span className="flex-1" />}
          <ChevronDown
            className={cn(
              'size-3.5 shrink-0 text-(--fg-faint) transition-transform duration-200 ease-out',
              open && 'rotate-180',
            )}
          />
        </button>

        <CollapsibleBody open={open}>
          <div className="space-y-0.5 p-1.5">
            {visibleEntries.map((entry) => (
              <SettledEntryRow key={entry.key} entry={entry} />
            ))}
            {isFanout && (
              <button
                type="button"
                data-testid="subagent-batch-expand-all"
                onClick={() => setShowAll((v) => !v)}
                className="flex h-7 w-full items-center gap-1.5 rounded-lg px-2.5 text-left text-[12px] text-muted-foreground transition-colors hover:bg-(--hl) hover:text-foreground"
              >
                <ChevronDown
                  className={cn(
                    'size-3.5 text-(--fg-faint) transition-transform duration-200 ease-out',
                    showAll && 'rotate-180',
                  )}
                />
                <span>{showAll ? t('Show fewer') : tf('Show {} more sub-agents', hiddenCount)}</span>
              </button>
            )}
          </div>
        </CollapsibleBody>
      </div>
    </div>
  )
}
