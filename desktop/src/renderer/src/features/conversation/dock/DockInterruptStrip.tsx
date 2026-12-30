import { AlertTriangle, Play, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Button } from '@/components/ui/button'
import { t, tf } from '@/i18n'
import { MAX_CONSECUTIVE_WORKER_FAILURES } from '@aries/core/attention'
import type { Agent } from '@aries/core/model'
import { dismissProblem, resumeCollaboration } from '../../orchestration'
import { Spark } from '../../shell/StatusMark'
import type { CommandDockModel } from './useCommandDockModel'

export function DockInterruptStrip({ agent, model }: { agent: Agent; model: CommandDockModel }) {
  const [confirmDiscard, setConfirmDiscard] = useState(false)

  useEffect(() => {
    if (!model.paused || model.pendingInbox === 0) setConfirmDiscard(false)
  }, [model.paused, model.pendingInbox])

  if (model.paused) {
    return (
      <div
        data-testid="collaboration-paused"
        className="flex items-center gap-2 border-b border-(--dot-warn)/30 bg-(--warn)/[0.08] px-3 py-1.5 text-xs"
      >
        <AlertTriangle className="size-(--icon-sm) shrink-0 text-(--warn)" />
        <span className="min-w-0 flex-1 truncate text-foreground">
          {(agent.consecutiveWorkerFailures ?? 0) >= MAX_CONSECUTIVE_WORKER_FAILURES
            ? t('Worker circuit breaker paused automatic wakeups after repeated failures')
            : t('Worker collaboration paused after stop')}
        </span>
        {model.pendingInbox > 0 && (
          <span className="shrink-0 rounded-md bg-(--warn)/15 px-1.5 py-0.5 text-2xs font-medium text-(--warn) tabular-nums">
            {tf('{} queued', model.pendingInbox)}
          </span>
        )}
        <Button
          size="sm"
          variant="secondary"
          className="h-6 px-2 text-xs"
          onClick={() => void resumeCollaboration(agent.id)}
        >
          <Play className="size-(--icon-xs)" />
          {t('Resume')}
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
          title={model.pendingInbox > 0 ? t('Dismiss and discard queued results') : t('Dismiss')}
          aria-label={model.pendingInbox > 0 ? t('Dismiss and discard queued results') : t('Dismiss')}
          onClick={() => {
            if (model.pendingInbox > 0) setConfirmDiscard(true)
            else void dismissProblem(agent.id)
          }}
        >
          <X className="size-(--icon-xs)" />
        </Button>
        <ConfirmDialog
          open={confirmDiscard}
          onOpenChange={setConfirmDiscard}
          title={t('Discard queued results?')}
          description={tf(
            model.pendingInbox === 1
              ? 'Discard {} queued worker result and clear this notice?'
              : 'Discard {} queued worker results and clear this notice?',
            model.pendingInbox,
          )}
          confirm={t('Discard')}
          cancel={t('Cancel')}
          destructive
          onConfirm={() => void dismissProblem(agent.id)}
        />
      </div>
    )
  }

  if (model.showPendingInbox) {
    return (
      <div
        data-testid="pending-inbox-banner"
        className="flex items-center gap-2 border-b border-primary/20 bg-primary/5 px-3 py-1.5 text-xs"
      >
        <Spark size={12} />
        <span className="min-w-0 flex-1 truncate text-foreground">
          {tf(
            model.pendingInbox === 1
              ? '{} subtask finished, awaiting summary'
              : '{} subtasks finished, awaiting summary',
            model.pendingInbox,
          )}
        </span>
        <Button
          size="sm"
          variant="secondary"
          className="h-6 px-2 text-xs"
          onClick={() => void resumeCollaboration(agent.id)}
        >
          <Play className="size-(--icon-xs)" />
          {t('Summarize now')}
        </Button>
      </div>
    )
  }

  return null
}
