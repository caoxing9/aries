import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Bell,
  Check,
  CheckCircle2,
  Copy,
  FileDiff,
  FolderOutput,
  GitBranch,
  Play,
  X,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Button } from '@/components/ui/button'
import { t, tf, useZh } from '@/i18n'
import { registerCommands, registerPage } from '@/lib/registry'
import { isCollaborationPaused, MAX_CONSECUTIVE_WORKER_FAILURES } from '@aries/core/attention'
import { isSupervisedWorker, isWorkerActionableForApply, workerExecutionReason, workerOutcome } from '@aries/core/model'
import { conversationTitle } from '@aries/core/sidebar'
import { goBack, openAgent, showPage, useApp } from '@/store/app'
import { PermissionCard } from '../agent/PermissionCard'
import { Mark } from '../composer/marks'
import {
  applyWorkerChanges,
  dismissAllProblems,
  dismissProblem,
  globalAttentionSummary,
  openWorkerDiffDialog,
  openWorkerView,
  resumeCollaboration,
} from './store'

function DecisionsPage() {
  useZh()
  const agents = useApp((s) => s.agents)
  const workspaces = useApp((s) => s.workspaces)
  const { decisions, problems, readyWorkers } = useMemo(() => globalAttentionSummary(agents), [agents])
  const [discardTarget, setDiscardTarget] = useState<{ ids: string[]; count: number } | null>(null)

  const jumpTo = (agentId: string, parentId?: string) => {
    const target = agents[agentId]
    if (target && isSupervisedWorker(target)) {
      let cur = target
      const seen = new Set<string>([cur.id])
      let topParentId: string | undefined = parentId
      while (isSupervisedWorker(cur)) {
        const nextId = cur.parentId || cur.lineage?.parentAgentId
        if (!nextId || seen.has(nextId)) break
        seen.add(nextId)
        const next = agents[nextId]
        if (!next || next.archived) break
        topParentId = next.id
        cur = next
      }
      if (topParentId && agents[topParentId] && !agents[topParentId].archived) {
        openAgent(topParentId)
        openWorkerView(topParentId, agentId)
        return
      }
    }
    if (parentId && agents[parentId] && !agents[parentId].archived) {
      openAgent(parentId)
      openWorkerView(parentId, agentId)
    } else {
      openAgent(agentId)
    }
  }

  const workspaceLabel = (workspaceId?: string) => {
    if (!workspaceId) return ''
    const w = workspaces[workspaceId]
    return w ? w.projectName || w.name : ''
  }

  const total = decisions.length + problems.length + readyWorkers.length

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col" data-testid="decisions-page">
      <header className="drag flex h-10 shrink-0 items-center gap-2 border-b pr-4 pl-[calc(var(--titlebar-inset,0px)+1rem)]">
        <Button variant="ghost" size="sm" className="no-drag h-7 px-2 text-muted-foreground" onClick={goBack}>
          <ArrowLeft className="size-(--icon-sm)" />
          {t('Back')}
        </Button>
        <div className="h-4 w-px bg-border" />
        <Bell className="size-(--icon-md) text-primary" />
        <h1 className="text-base font-semibold">{t('Needs you')}</h1>
        {total > 0 && (
          <span className="rounded-full bg-muted px-2 py-0.5 text-2xs font-medium text-muted-foreground">{total}</span>
        )}
      </header>

      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-6 py-6">
        <div className="mx-auto flex w-full max-w-[920px] flex-col gap-6">
          {total === 0 && (
            <div className="flex flex-col items-center justify-center gap-2 py-20 text-center text-muted-foreground">
              <CheckCircle2 className="size-8 opacity-50" />
              <p className="text-base font-medium text-foreground">{t('All clear')}</p>
              <p className="text-sm">
                {t('No pending approvals, blocked workers, or unread reviews across your workspaces.')}
              </p>
            </div>
          )}

          {decisions.length > 0 && (
            <section className="flex flex-col gap-2.5">
              <h2 className="flex items-center gap-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                <span>{t('Decisions')}</span>
                <span className="rounded-full bg-primary/15 px-1.5 py-0.5 text-2xs text-primary">
                  {decisions.length}
                </span>
              </h2>
              {decisions.map(({ agent, parent, permission }) => (
                <div key={`${agent.id}:${permission.id}`} className="flex flex-col gap-1">
                  <div className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
                    <Mark provider={agent.provider} size={14} />
                    <span className="truncate font-medium text-foreground">
                      {agent.lineage?.label || conversationTitle(agent)}
                    </span>
                    {parent && <span className="truncate text-xs">{tf('in {}', conversationTitle(parent))}</span>}
                    {workspaceLabel(agent.workspaceId) && (
                      <span className="text-2xs opacity-70">· {workspaceLabel(agent.workspaceId)}</span>
                    )}
                    <button
                      type="button"
                      onClick={() => jumpTo(agent.id, parent?.id)}
                      className="ml-auto flex shrink-0 items-center gap-1 text-xs text-primary hover:underline"
                    >
                      {t('Open')}
                      <ArrowUpRight className="size-(--icon-xs)" />
                    </button>
                  </div>
                  <PermissionCard agentId={agent.id} permission={permission} />
                </div>
              ))}
            </section>
          )}

          {problems.length > 0 && (
            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <h2 className="flex items-center gap-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                  <span>{t('Problems')}</span>
                  <span className="rounded-full bg-(--danger)/15 px-1.5 py-0.5 text-2xs text-(--danger)">
                    {problems.length}
                  </span>
                </h2>
                {problems.length > 1 && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                    data-testid="dismiss-all-problems"
                    onClick={() => {
                      const ids = problems.map((a) => a.id)
                      const queuedTotal = problems.reduce(
                        (n, a) => n + (isCollaborationPaused(a) ? (a.pendingInboxCount ?? 0) : 0),
                        0,
                      )
                      if (queuedTotal > 0) setDiscardTarget({ ids, count: queuedTotal })
                      else void dismissAllProblems(ids)
                    }}
                  >
                    {t('Clear all')}
                  </Button>
                )}
              </div>
              {problems.map((a) => {
                const paused = isCollaborationPaused(a)
                const breakerTripped = (a.consecutiveWorkerFailures ?? 0) >= MAX_CONSECUTIVE_WORKER_FAILURES
                const interrupted = !paused && workerOutcome(a) === 'interrupted'
                const rawParent = isSupervisedWorker(a) && a.parentId ? agents[a.parentId] : undefined
                const parent = rawParent && !rawParent.archived ? rawParent : undefined
                const pendingInbox = a.pendingInboxCount ?? 0
                const reason = paused
                  ? breakerTripped
                    ? t('Worker circuit breaker paused automatic wakeups after repeated failures')
                    : t('Worker orchestration paused — click Resume to deliver queued results')
                  : interrupted
                    ? workerExecutionReason(a) || t('Interrupted')
                    : t('Last turn failed')
                const dismissLabel = paused && pendingInbox > 0 ? t('Dismiss and discard queued results') : t('Dismiss')
                return (
                  <div
                    key={a.id}
                    className={`flex flex-wrap items-center gap-3 rounded-xl border bg-card px-4 py-3 ${
                      interrupted ? 'border-(--dot-warning)/40' : 'border-(--danger)/30'
                    }`}
                  >
                    <AlertTriangle
                      className={`size-(--icon-md) shrink-0 ${interrupted ? 'text-(--warn)' : 'text-(--danger)'}`}
                    />
                    <div className="flex min-w-[200px] flex-1 flex-col gap-0.5">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate text-base font-medium text-foreground">
                          {a.lineage?.label || conversationTitle(a)}
                        </span>
                        {parent && (
                          <span
                            className="max-w-[240px] shrink-0 truncate text-xs text-muted-foreground"
                            title={conversationTitle(parent)}
                          >
                            {tf('in {}', conversationTitle(parent))}
                          </span>
                        )}
                        {paused && pendingInbox > 0 && (
                          <span className="shrink-0 rounded-md bg-(--warn)/15 px-1.5 py-0.5 text-2xs font-medium text-(--warn) tabular-nums">
                            {tf('{} queued', pendingInbox)}
                          </span>
                        )}
                      </div>
                      <span className="text-xs text-muted-foreground">{reason}</span>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      {paused && (
                        <Button
                          size="sm"
                          variant="secondary"
                          className="h-8 px-3 text-sm"
                          onClick={() => void resumeCollaboration(a.id)}
                        >
                          <Play className="size-(--icon-sm)" />
                          {t('Resume')}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-8 px-2.5 text-sm"
                        onClick={() => jumpTo(a.id, parent?.id)}
                      >
                        {t('Open')}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-8 px-2 text-sm text-muted-foreground hover:text-foreground"
                        title={dismissLabel}
                        aria-label={dismissLabel}
                        data-testid={`dismiss-problem-${a.id}`}
                        onClick={() => {
                          if (paused && pendingInbox > 0) setDiscardTarget({ ids: [a.id], count: pendingInbox })
                          else void dismissProblem(a.id)
                        }}
                      >
                        <X className="size-(--icon-sm)" />
                        {t('Dismiss')}
                      </Button>
                    </div>
                  </div>
                )
              })}
            </section>
          )}

          {readyWorkers.length > 0 && (
            <section className="flex flex-col gap-2">
              <h2 className="flex items-center gap-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                <span>{t('Ready to review')}</span>
                <span className="rounded-full bg-muted px-1.5 py-0.5 text-2xs">{readyWorkers.length}</span>
              </h2>
              {readyWorkers.map((w) => {
                const diff = w.lineage?.diffStat
                const artifacts = w.lineage?.artifacts ?? []
                const isIsoDir = w.lineage?.isolation === 'isolated-dir'
                const parent = w.parentId ? agents[w.parentId] : undefined
                return (
                  <div key={w.id} className="flex flex-wrap items-center gap-3 rounded-xl border bg-card px-4 py-3">
                    <Mark provider={w.provider} size={18} />
                    <div className="flex min-w-[200px] flex-1 flex-col gap-0.5">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-base font-medium text-foreground">
                          {w.lineage?.label || w.title}
                        </span>
                        {w.lineage?.isolation === 'worktree' && (
                          <span className="flex items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                            <GitBranch className="size-(--icon-xs)" />
                            {t('Worktree')}
                          </span>
                        )}
                        {isIsoDir && (
                          <span className="flex items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
                            <FolderOutput className="size-(--icon-xs)" />
                            {t('Isolated')}
                          </span>
                        )}
                      </div>
                      <span className="truncate text-xs text-muted-foreground">
                        {parent ? tf('in {}', conversationTitle(parent)) : workspaceLabel(w.workspaceId)}
                        {diff && ` · +${diff.additions} −${diff.deletions}`}
                        {isIsoDir &&
                          artifacts.length > 0 &&
                          ` · ${tf(artifacts.length === 1 ? '{} file' : '{} files', artifacts.length)}`}
                      </span>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      {w.lineage?.isolation === 'worktree' && isWorkerActionableForApply(w) && (
                        <>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-8 px-3 text-sm"
                            onClick={() => openWorkerDiffDialog(w)}
                          >
                            <FileDiff className="size-(--icon-sm)" />
                            {t('Preview diff')}
                          </Button>
                          <Button size="sm" className="h-8 px-3 text-sm" onClick={() => void applyWorkerChanges(w)}>
                            <Check className="size-(--icon-sm)" />
                            {t('Apply changes')}
                          </Button>
                        </>
                      )}
                      {isIsoDir && isWorkerActionableForApply(w) && artifacts.length > 0 && (
                        <Button size="sm" className="h-8 px-3 text-sm" onClick={() => void applyWorkerChanges(w)}>
                          <Copy className="size-(--icon-sm)" />
                          {t('Copy to workspace')}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="secondary"
                        className="h-8 px-3 text-sm"
                        onClick={() => jumpTo(w.id, w.parentId)}
                      >
                        {t('Inspect')}
                      </Button>
                    </div>
                  </div>
                )
              })}
            </section>
          )}
        </div>
      </div>
      <ConfirmDialog
        open={discardTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDiscardTarget(null)
        }}
        title={t('Discard queued results?')}
        description={
          discardTarget
            ? tf(
                discardTarget.count === 1
                  ? 'Discard {} queued worker result and clear this notice?'
                  : 'Discard {} queued worker results and clear this notice?',
                discardTarget.count,
              )
            : ''
        }
        confirm={t('Discard')}
        cancel={t('Cancel')}
        destructive
        onConfirm={() => {
          if (!discardTarget) return
          if (discardTarget.ids.length === 1) void dismissProblem(discardTarget.ids[0])
          else void dismissAllProblems(discardTarget.ids)
        }}
      />
    </div>
  )
}

registerPage({
  id: 'decisions',
  label: 'Needs you',
  icon: <Bell className="size-(--icon-md)" />,
  component: DecisionsPage,
})

registerCommands([
  {
    id: 'decisions.open',
    label: 'Needs you (decisions & workers)',
    group: 'Go to',
    shortcut: '⌘I',
    keywords: ['decisions', 'approvals', 'inbox', 'workers', 'attention'],
    run: () => showPage('decisions'),
  },
])

export { DecisionsPage }
