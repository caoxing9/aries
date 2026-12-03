// Interactive view for an Aries-managed supervised worker (reviewer, `/btw` side chat,
// or delegated worktree worker), opened in place of its parent conversation with Esc / Back.

import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  GitBranch,
  MessageSquareReply,
  ShieldCheck,
  Square,
  Trash2,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { t, tf, useZh } from '@/i18n'
import { isRunning } from '@aries/core/model'
import { loadTimeline, stopAgent, useApp } from '@/store/app'
import { Mark } from '../composer/marks'
import { StatusDot } from '../StatusDot'
import { TimelineActionsContext } from '../conversation/MessageActions'
import { Timeline } from '../timeline/Timeline'
import { PermissionCard } from '../agent/PermissionCard'
import {
  applyWorkerChanges,
  cleanupWorker,
  closeWorkerView,
  lastAssistantReply,
  promoteWorker,
  sendToWorker,
  sendWorkerFeedbackToParent,
} from './store'

function roleLabel(role?: string): string {
  switch (role) {
    case 'reviewer':
      return t('Review')
    case 'side':
      return t('Side chat')
    case 'compare':
      return t('Compare')
    default:
      return t('Worker')
  }
}

export function WorkerView({ parentId, workerId }: { parentId: string; workerId: string }) {
  useZh()
  const worker = useApp((s) => s.agents[workerId])
  const timeline = useApp((s) => s.timelines[workerId])
  const providers = useApp((s) => s.providers)
  const [replyText, setReplyText] = useState('')
  const [sending, setSending] = useState(false)
  const [applying, setApplying] = useState(false)

  useEffect(() => {
    void loadTimeline(workerId)
  }, [workerId])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) closeWorkerView()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const actions = useMemo(() => ({ agentId: workerId, readOnly: false }), [workerId])

  if (!worker) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 text-muted-foreground">
        <p className="text-[13px]">{t('Worker no longer exists')}</p>
        <Button size="sm" variant="secondary" onClick={closeWorkerView}>
          {t('Back')}
        </Button>
      </div>
    )
  }

  const running = isRunning(worker)
  const lineage = worker.lineage
  const providerLabel = providers.find((p) => p.id === worker.provider)?.label ?? worker.provider
  const isReadOnly = lineage?.isolation === 'shared-readonly'
  const isWorktree = lineage?.isolation === 'worktree'
  const diff = lineage?.diffStat
  const canApply = isWorktree && !running && !lineage?.worktreeRemoved && !lineage?.appliedAt
  const canSendBack =
    !running && (lineage?.role === 'reviewer' || lineage?.role === 'side' || lineage?.role === 'worker')

  const sendFollowUp = async () => {
    const trimmed = replyText.trim()
    if (!trimmed || sending) return
    setSending(true)
    const ok = await sendToWorker(worker.id, trimmed)
    setSending(false)
    if (ok) setReplyText('')
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="worker-view">
      {/* Header bar */}
      <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-2 border-b px-4 py-1.5">
        <Button variant="ghost" size="sm" className="h-7 px-2 text-muted-foreground" onClick={closeWorkerView}>
          <ArrowLeft className="size-3.5" />
          {t('Back')}
        </Button>
        <div className="h-4 w-px bg-border" />
        <Mark provider={worker.provider} size={15} />
        <span className="max-w-44 truncate text-[13px] font-medium text-foreground">
          {lineage?.label || worker.title}
        </span>
        <span className="rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
          {roleLabel(lineage?.role)}
        </span>
        <span className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
          {worker.model || providerLabel}
        </span>
        {isReadOnly && (
          <span className="flex items-center gap-1 rounded-md bg-primary/10 px-1.5 py-0.5 text-[11px] font-medium text-primary">
            <ShieldCheck className="size-3" />
            {t('Read-only')}
          </span>
        )}
        {isWorktree && (
          <span className="flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
            <GitBranch className="size-3" />
            {t('Worktree')}
          </span>
        )}
        {diff && (diff.additions > 0 || diff.deletions > 0 || diff.files.length > 0) && (
          <span className="flex items-center gap-1 font-mono text-[11px]">
            <span className="text-(--success)">+{diff.additions}</span>
            <span className="text-(--danger)">−{diff.deletions}</span>
          </span>
        )}

        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <span className="mr-1 flex items-center gap-1.5 text-[12px] text-muted-foreground">
            <StatusDot
              status={
                worker.pending.length
                  ? 'needs-you'
                  : running
                    ? 'running'
                    : worker.status === 'error'
                      ? 'failed'
                      : 'done'
              }
            />
          </span>
          {canSendBack && (
            <Button
              size="sm"
              variant="secondary"
              className="h-7 px-2 text-[12px]"
              onClick={() => {
                const reply = lastAssistantReply(worker.id)
                sendWorkerFeedbackToParent(parentId, worker, reply)
              }}
            >
              <MessageSquareReply className="size-3.5" />
              {lineage?.role === 'reviewer' ? t('Send to fix') : t('Quote to main')}
            </Button>
          )}
          {canApply && (
            <Button
              size="sm"
              className="h-7 px-2 text-[12px]"
              disabled={applying}
              onClick={async () => {
                setApplying(true)
                await applyWorkerChanges(worker, false)
                setApplying(false)
              }}
            >
              <Check className="size-3.5" />
              {t('Apply changes')}
            </Button>
          )}
          {lineage?.appliedAt && (
            <span className="flex items-center gap-1 text-[11.5px] font-medium text-(--success)">
              <Check className="size-3.5" />
              {t('Applied')}
            </span>
          )}
          {lineage?.visibility !== 'promoted' && (
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-[12px] text-muted-foreground"
              title={t('Promote to sidebar conversation')}
              onClick={() => void promoteWorker(worker.id)}
            >
              <ArrowUpRight className="size-3.5" />
              {t('Promote')}
            </Button>
          )}
          {running ? (
            <Button size="sm" variant="outline" className="h-7 px-2 text-[12px]" onClick={() => stopAgent(worker.id)}>
              <Square className="size-3" />
              {t('Stop')}
            </Button>
          ) : (
            <Button
              size="icon"
              variant="ghost"
              className="size-7 text-muted-foreground hover:text-(--danger)"
              title={t('Archive worker')}
              aria-label={t('Archive worker')}
              onClick={() => void cleanupWorker(worker.id)}
            >
              <Trash2 className="size-3.5" />
            </Button>
          )}
        </div>
      </div>

      {/* Live streaming timeline */}
      <TimelineActionsContext.Provider value={actions}>
        <div className="relative flex min-h-0 flex-1 flex-col">
          <Timeline agentId={worker.id} timeline={timeline} running={running} />
        </div>
      </TimelineActionsContext.Provider>

      {/* Bottom permissions + quick follow-up input */}
      <div className="mx-auto w-full max-w-[var(--content-width,868px)] px-6 pb-4">
        {worker.pending[0] && (
          <PermissionCard key={worker.pending[0].id} agentId={worker.id} permission={worker.pending[0]} />
        )}
        <div className="flex items-center gap-2 rounded-xl border bg-card px-3 py-1.5 shadow-sm focus-within:border-primary/60">
          <input
            value={replyText}
            onChange={(e) => setReplyText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void sendFollowUp()
              }
            }}
            placeholder={tf('Follow up with {}…', providerLabel)}
            className="h-8 min-w-0 flex-1 bg-transparent text-[13.5px] text-foreground outline-none placeholder:text-muted-foreground"
          />
          <Button
            size="sm"
            className="h-7 px-3 text-[12px]"
            disabled={!replyText.trim() || sending}
            onClick={() => void sendFollowUp()}
          >
            {t('Send')}
          </Button>
        </div>
      </div>
    </div>
  )
}
