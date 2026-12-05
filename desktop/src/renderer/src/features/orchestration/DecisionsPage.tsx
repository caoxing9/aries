// Global "Needs You / Decisions" inbox: aggregates pending permissions & questions,
// failed/paused orchestrations, and ready workers across all projects & supervised workers.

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
  Sparkles,
} from 'lucide-react'
import { useMemo } from 'react'
import { Button } from '@/components/ui/button'
import { t, tf, useZh } from '@/i18n'
import { registerCommands, registerPage } from '@/lib/registry'
import { isSupervisedWorker, isWorkerActionableForApply, workerOutcome } from '@aries/core/model'
import { conversationTitle } from '@aries/core/sidebar'
import { goBack, openAgent, showPage, useApp } from '@/store/app'
import { PermissionCard } from '../agent/PermissionCard'
import { Mark } from '../composer/marks'
import {
  applyWorkerChanges,
  globalAttentionSummary,
  openWorkerDiffDialog,
  openWorkerView,
  resumeCollaboration,
} from './store'

function DecisionsPage() {
  useZh()
  const agents = useApp((s) => s.agents)
  const workspaces = useApp((s) => s.workspaces)
  const { decisions, problems, readyWorkers, doneConversations } = useMemo(
    () => globalAttentionSummary(agents),
    [agents],
  )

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

  const total = decisions.length + problems.length + readyWorkers.length + doneConversations.length

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col" data-testid="decisions-page">
      <header className="drag flex h-10 shrink-0 items-center gap-2 border-b pr-4 pl-[calc(var(--titlebar-inset,0px)+1rem)]">
        <Button variant="ghost" size="sm" className="no-drag h-7 px-2 text-muted-foreground" onClick={goBack}>
          <ArrowLeft className="size-3.5" />
          {t('Back')}
        </Button>
        <div className="h-4 w-px bg-border" />
        <Bell className="size-4 text-primary" />
        <h1 className="text-[14px] font-semibold">{t('Needs you')}</h1>
        {total > 0 && (
          <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
            {total}
          </span>
        )}
      </header>

      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-6 py-6">
        <div className="mx-auto flex w-full max-w-[920px] flex-col gap-6">
          {total === 0 && (
            <div className="flex flex-col items-center justify-center gap-2 py-20 text-center text-muted-foreground">
              <CheckCircle2 className="size-8 opacity-50" />
              <p className="text-[14px] font-medium text-foreground">{t('All clear')}</p>
              <p className="text-[12.5px]">
                {t('No pending approvals, blocked workers, or unread reviews across your workspaces.')}
              </p>
            </div>
          )}

          {/* 1. Decisions (approvals & questions across all threads + supervised workers) */}
          {decisions.length > 0 && (
            <section className="flex flex-col gap-2.5">
              <h2 className="flex items-center gap-2 text-[12px] font-semibold tracking-wide text-muted-foreground uppercase">
                <span>{t('Decisions')}</span>
                <span className="rounded-full bg-primary/15 px-1.5 py-0.5 text-[10.5px] text-primary">
                  {decisions.length}
                </span>
              </h2>
              {decisions.map(({ agent, parent, permission }) => (
                <div key={`${agent.id}:${permission.id}`} className="flex flex-col gap-1">
                  <div className="flex items-center gap-2 px-1 text-[12px] text-muted-foreground">
                    <Mark provider={agent.provider} size={14} />
                    <span className="truncate font-medium text-foreground">
                      {agent.lineage?.label || conversationTitle(agent)}
                    </span>
                    {parent && <span className="truncate text-[11.5px]">{tf('in {}', conversationTitle(parent))}</span>}
                    {workspaceLabel(agent.workspaceId) && (
                      <span className="text-[11px] opacity-70">· {workspaceLabel(agent.workspaceId)}</span>
                    )}
                    <button
                      type="button"
                      onClick={() => jumpTo(agent.id, parent?.id)}
                      className="ml-auto flex shrink-0 items-center gap-1 text-[11.5px] text-primary hover:underline"
                    >
                      {t('Open')}
                      <ArrowUpRight className="size-3" />
                    </button>
                  </div>
                  <PermissionCard agentId={agent.id} permission={permission} />
                </div>
              ))}
            </section>
          )}

          {/* 2. Problems (failed runs, stopped collaboration, tripped circuit breakers) */}
          {problems.length > 0 && (
            <section className="flex flex-col gap-2">
              <h2 className="flex items-center gap-2 text-[12px] font-semibold tracking-wide text-muted-foreground uppercase">
                <span>{t('Problems')}</span>
                <span className="rounded-full bg-(--danger)/15 px-1.5 py-0.5 text-[10.5px] text-(--danger)">
                  {problems.length}
                </span>
              </h2>
              {problems.map((a) => {
                const paused = a.collaborationStopped || (a.consecutiveWorkerFailures ?? 0) >= 3
                const interrupted = !paused && workerOutcome(a) === 'interrupted'
                return (
                  <div
                    key={a.id}
                    className={`flex flex-wrap items-center gap-3 rounded-xl border bg-card px-4 py-3 ${
                      interrupted ? 'border-(--dot-warning)/40' : 'border-(--danger)/30'
                    }`}
                  >
                    <AlertTriangle className={`size-4 shrink-0 ${interrupted ? 'text-(--warn)' : 'text-(--danger)'}`} />
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="truncate text-[13.5px] font-medium text-foreground">
                        {a.lineage?.label || conversationTitle(a)}
                      </span>
                      <span className="text-[12px] text-muted-foreground">
                        {paused
                          ? t('Worker orchestration paused — click Resume to deliver queued results')
                          : interrupted
                            ? a.lineage?.interruptedReason || t('Interrupted')
                            : t('Last turn failed')}
                      </span>
                    </div>
                    {paused && (
                      <Button
                        size="sm"
                        variant="secondary"
                        className="h-8 px-3 text-[12.5px]"
                        onClick={() => void resumeCollaboration(a.id)}
                      >
                        <Play className="size-3.5" />
                        {t('Resume')}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-8 px-2.5 text-[12.5px]"
                      onClick={() => jumpTo(a.id, a.parentId)}
                    >
                      {t('Open')}
                    </Button>
                  </div>
                )
              })}
            </section>
          )}

          {/* 3. Ready (finished workers with diffs/reviews + unseen finished conversations) */}
          {(readyWorkers.length > 0 || doneConversations.length > 0) && (
            <section className="flex flex-col gap-2">
              <h2 className="flex items-center gap-2 text-[12px] font-semibold tracking-wide text-muted-foreground uppercase">
                <span>{t('Ready to review')}</span>
                <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10.5px]">
                  {readyWorkers.length + doneConversations.length}
                </span>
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
                        <span className="truncate text-[13.5px] font-medium text-foreground">
                          {w.lineage?.label || w.title}
                        </span>
                        {w.lineage?.isolation === 'worktree' && (
                          <span className="flex items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                            <GitBranch className="size-3" />
                            {t('Worktree')}
                          </span>
                        )}
                        {isIsoDir && (
                          <span className="flex items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                            <FolderOutput className="size-3" />
                            {t('Isolated')}
                          </span>
                        )}
                      </div>
                      <span className="truncate text-[12px] text-muted-foreground">
                        {parent ? tf('in {}', conversationTitle(parent)) : workspaceLabel(w.workspaceId)}
                        {diff && ` · +${diff.additions} −${diff.deletions}`}
                        {isIsoDir &&
                          artifacts.length > 0 &&
                          ` · ${tf(artifacts.length === 1 ? '{} file' : '{} files', artifacts.length)}`}
                      </span>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      {w.lineage?.isolation === 'worktree' && isWorkerActionableForApply(w, parent) && (
                        <>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-8 px-3 text-[12.5px]"
                            onClick={() => openWorkerDiffDialog(w)}
                          >
                            <FileDiff className="size-3.5" />
                            {t('Preview diff')}
                          </Button>
                          <Button
                            size="sm"
                            className="h-8 px-3 text-[12.5px]"
                            onClick={() => void applyWorkerChanges(w)}
                          >
                            <Check className="size-3.5" />
                            {t('Apply changes')}
                          </Button>
                        </>
                      )}
                      {isIsoDir && isWorkerActionableForApply(w, parent) && artifacts.length > 0 && (
                        <Button size="sm" className="h-8 px-3 text-[12.5px]" onClick={() => void applyWorkerChanges(w)}>
                          <Copy className="size-3.5" />
                          {t('Copy to workspace')}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="secondary"
                        className="h-8 px-3 text-[12.5px]"
                        onClick={() => jumpTo(w.id, w.parentId)}
                      >
                        {t('Inspect')}
                      </Button>
                    </div>
                  </div>
                )
              })}
              {doneConversations.map((a) => (
                <div key={a.id} className="flex items-center gap-3 rounded-xl border bg-card px-4 py-3">
                  <Sparkles className="size-4 shrink-0 text-primary" />
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate text-[13.5px] font-medium text-foreground">{conversationTitle(a)}</span>
                    <span className="truncate text-[12px] text-muted-foreground">
                      {workspaceLabel(a.workspaceId)} · {a.model || a.provider}
                    </span>
                  </div>
                  <Button size="sm" variant="secondary" className="h-8 px-3 text-[12.5px]" onClick={() => jumpTo(a.id)}>
                    {t('Open')}
                  </Button>
                </div>
              ))}
            </section>
          )}
        </div>
      </div>
    </div>
  )
}

registerPage({
  id: 'decisions',
  label: 'Needs you',
  icon: <Bell className="size-4" />,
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
