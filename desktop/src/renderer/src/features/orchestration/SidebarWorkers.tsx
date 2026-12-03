// Tree-view rendering of supervised orchestration child workers underneath
// their parent conversation in the sidebar (active when `orchestrationDisplay`
// is `'sidebar-tree'`).

import { Archive, ArrowUpRight, Check, ChevronDown, Ellipsis, GitBranch, ShieldCheck, Square } from 'lucide-react'
import { useState } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { t } from '@/i18n'
import { type Agent, isRunning } from '@aries/core/model'
import { conversationTitle, rowStatus } from '@aries/core/sidebar'
import { cn } from '@/lib/utils'
import { openAgent, stopAgent, useApp } from '@/store/app'
import { Mark } from '../composer/marks'
import { StatusMark } from '../shell/StatusMark'
import { applyWorkerChanges, cleanupWorker, openWorkerView, promoteWorker, useOrchestration } from './store'

/** Compact fold toggle shown on the parent conversation row in sidebar-tree mode. */
export function SidebarTreeToggle({
  count,
  expanded,
  onToggle,
}: {
  count: number
  expanded: boolean
  onToggle: () => void
}) {
  return (
    <span
      role="button"
      tabIndex={0}
      aria-label={t('Subtasks')}
      title={t('Subtasks')}
      onClick={(e) => {
        e.stopPropagation()
        onToggle()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          e.stopPropagation()
          onToggle()
        }
      }}
      className="flex h-[18px] shrink-0 items-center gap-0.5 rounded-full bg-foreground/[0.06] px-1.5 text-[10.5px] font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.12] hover:text-foreground"
      data-testid="sidebar-tree-toggle"
    >
      <span>{count}</span>
      <ChevronDown className={cn('size-2.5 transition-transform', !expanded && '-rotate-90')} />
    </span>
  )
}

/** Indented tree branch listing a conversation's supervised child workers. */
export function SidebarWorkerTree({ parentId, workers }: { parentId: string; workers: Agent[] }) {
  const openWorker = useOrchestration((s) => (s.openWorker?.parentId === parentId ? s.openWorker : null))
  const parentOpen = useApp((s) => s.view.kind === 'workspace' && s.view.agentId === parentId)
  if (!workers.length) return null

  return (
    <div className="relative mx-2 mb-1 pl-4" data-testid="sidebar-worker-tree">
      {workers.map((w, idx) => (
        <SidebarWorkerRow
          key={w.id}
          parentId={parentId}
          worker={w}
          isLast={idx === workers.length - 1}
          selected={parentOpen && openWorker?.workerId === w.id}
        />
      ))}
    </div>
  )
}

function SidebarWorkerRow({
  parentId,
  worker: w,
  isLast,
  selected,
}: {
  parentId: string
  worker: Agent
  isLast: boolean
  selected: boolean
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  const running = isRunning(w)
  const status = rowStatus(w)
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
    openAgent(parentId)
    openWorkerView(parentId, w.id)
  }

  return (
    <div className="relative flex items-center" data-testid="sidebar-worker-row" data-selected={selected || undefined}>
      {/* Tree trunk & curved branch connector */}
      <span
        aria-hidden
        className={cn(
          'pointer-events-none absolute -left-2.5 w-2.5 border-l border-border/75',
          isLast ? 'top-0 h-[15px] rounded-bl-[5px] border-b' : 'top-0 bottom-0',
        )}
      />
      {!isLast && (
        <span aria-hidden className="pointer-events-none absolute top-[14px] -left-2.5 h-px w-2.5 bg-border/75" />
      )}

      <div
        className={cn(
          'group flex h-[28px] min-w-0 flex-1 items-center rounded-md pr-1 transition-colors hover:bg-sidebar-accent/60',
          selected && 'bg-sidebar-accent',
        )}
      >
        <button
          type="button"
          onClick={open}
          className="flex h-full min-w-0 flex-1 items-center gap-1.5 pl-1.5 text-left"
        >
          <Mark provider={w.provider} size={13} />
          <span className="min-w-0 flex-1 truncate text-[12.5px] text-foreground/90">{label}</span>
          {canApply && diff ? (
            <span className="shrink-0 font-mono text-[10px] leading-none">
              <span className="text-(--diff-add)">+{diff.additions}</span>
              {diff.deletions > 0 && <span className="ml-0.5 text-(--diff-del)">−{diff.deletions}</span>}
            </span>
          ) : lineage?.appliedAt ? (
            <span className="shrink-0 text-[10px] text-(--diff-add)">✓</span>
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
              className="flex size-5 items-center justify-center rounded text-(--diff-add) hover:bg-foreground/[0.08]"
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
              <DropdownMenuItem onSelect={() => void promoteWorker(w.id)}>
                <ArrowUpRight className="size-3.5" />
                {t('Promote to sidebar')}
              </DropdownMenuItem>
              {running && (
                <DropdownMenuItem onSelect={() => stopAgent(w.id)}>
                  <Square className="size-3.5" />
                  {t('Stop')}
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={() => void cleanupWorker(w.id, false)}>
                <Archive className="size-3.5" />
                {t('Archive worker')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        {/* Status dot when not hovering */}
        {status !== 'idle' && (
          <span
            className={cn(
              'pointer-events-none flex shrink-0 items-center overflow-hidden transition-opacity group-focus-within:max-w-0 group-focus-within:opacity-0 group-hover:max-w-0 group-hover:opacity-0',
              menuOpen ? 'max-w-0 opacity-0' : 'max-w-[18px]',
            )}
          >
            <StatusMark status={status} className="mr-1" />
          </span>
        )}
      </div>
    </div>
  )
}
