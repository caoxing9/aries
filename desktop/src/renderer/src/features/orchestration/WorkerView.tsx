// Interactive view for an Aries-managed supervised worker (reviewer, `/btw` side chat,
// or delegated worktree worker). Shown side-by-side inside the right Explorer workspace
// (`embedded`) on normal screens, with a full-pane fallback on narrow screens.

import {
  ArrowLeft,
  Check,
  ChevronDown,
  GitBranch,
  MessageSquareReply,
  Shield,
  ShieldCheck,
  Square,
  Trash2,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { t, tf, useZh } from '@/i18n'
import { isRunning, type Opt } from '@aries/core/model'
import { cn } from '@/lib/utils'
import { loadTimeline, setAgentMode, stopAgent, upsertAgent, useApp } from '@/store/app'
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

function WorkerModePicker({ workerId, modeId, modes }: { workerId: string; modeId?: string; modes: Opt[] }) {
  if (!modes.length) return null
  const current = modes.find((m) => m.id === modeId) ?? modes[0]
  const pick = (id: string) => {
    const existing = useApp.getState().agents[workerId]
    if (existing) upsertAgent({ ...existing, modeId: id })
    setAgentMode(workerId, id)
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={t('Permissions')}
          title={t('Permissions')}
          data-testid="worker-mode-picker"
          className="flex h-5 shrink-0 items-center gap-1 rounded-md bg-muted px-1.5 text-[10.5px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <Shield className="size-2.5 shrink-0" />
          <span className="max-w-24 truncate">{t(current.label)}</span>
          <ChevronDown className="size-2.5 shrink-0 opacity-70" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" sideOffset={4} className="max-w-[calc(100vw-24px)] min-w-56 p-1">
        <DropdownMenuLabel className="px-2 pt-1 pb-1 text-[11px] font-medium text-muted-foreground">
          {t('Permissions')}
        </DropdownMenuLabel>
        {modes.map((m) => (
          <DropdownMenuItem key={m.id} onSelect={() => pick(m.id)} className="flex items-start gap-2 px-2 py-1.5">
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="text-[12.5px] font-medium text-foreground">{t(m.label)}</span>
              {m.description && (
                <span className="text-[11px] leading-snug text-muted-foreground">{t(m.description)}</span>
              )}
            </span>
            {m.id === current.id && <Check className="mt-0.5 size-3.5 shrink-0 text-primary" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function WorkerView({
  parentId,
  workerId,
  embedded = false,
}: {
  parentId: string
  workerId: string
  /** True when mounted inside the right-hand Explorer workspace beside the main conversation. */
  embedded?: boolean
}) {
  useZh()
  const worker = useApp((s) => s.agents[workerId])
  const timeline = useApp((s) => s.timelines[workerId])
  const providers = useApp((s) => s.providers)
  const [replyText, setReplyText] = useState('')
  const [sending, setSending] = useState(false)
  const [applying, setApplying] = useState(false)

  useEffect(() => {
    // `openWorkerView` already kicks off `loadTimeline`; only fetch if missing (e.g. direct mount).
    if (!useApp.getState().timelines[workerId]) void loadTimeline(workerId)
  }, [workerId])

  useEffect(() => {
    if (embedded) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) closeWorkerView(true)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [embedded])

  const actions = useMemo(() => ({ agentId: workerId, readOnly: false }), [workerId])

  if (!worker || worker.archived) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 text-muted-foreground">
        <p className="text-[13px]">{t('Worker no longer exists')}</p>
        {!embedded && (
          <Button size="sm" variant="secondary" onClick={() => closeWorkerView(true)}>
            {t('Back')}
          </Button>
        )}
      </div>
    )
  }

  const running = isRunning(worker)
  const lineage = worker.lineage
  const providerObj = providers.find((p) => p.id === worker.provider)
  const providerLabel = providerObj?.label ?? worker.provider
  const workerModes = worker.modes.length ? worker.modes : (providerObj?.modes ?? [])
  const isReadOnly = lineage?.isolation === 'shared-readonly'
  const isWorktree = lineage?.isolation === 'worktree'
  const diff = lineage?.diffStat
  const hasDiff = !!diff && (diff.additions > 0 || diff.deletions > 0 || diff.files.length > 0)
  const canApply = isWorktree && !running && !lineage?.worktreeRemoved && !lineage?.appliedAt && hasDiff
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
    <div className="flex min-h-0 flex-1 flex-col" data-testid="worker-view" data-embedded={embedded || undefined}>
      {/* Compact header bar */}
      <div
        className={cn(
          'flex shrink-0 flex-wrap items-center gap-1.5 border-b',
          embedded ? 'px-3 py-1.5' : 'min-h-10 gap-2 px-4 py-1.5',
        )}
      >
        {!embedded && (
          <>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-muted-foreground"
              onClick={() => closeWorkerView(true)}
            >
              <ArrowLeft className="size-3.5" />
              {t('Back')}
            </Button>
            <div className="h-4 w-px bg-border" />
          </>
        )}
        <Mark provider={worker.provider} size={14} />
        <span className="max-w-44 truncate text-[12.5px] font-medium text-foreground">
          {lineage?.label || worker.title}
        </span>
        <span
          className="rounded-md bg-muted px-1.5 py-0.5 text-[10.5px] text-muted-foreground"
          title={
            lineage?.role === 'side' && lineage.contextMode === 'fork'
              ? t('Forked from parent conversation')
              : lineage?.role === 'side' && lineage.contextMode === 'brief'
                ? t('Carries parent conversation context summary')
                : undefined
          }
        >
          {roleLabel(lineage?.role)}
        </span>
        {!embedded && (
          <span className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground">
            {worker.model || providerLabel}
          </span>
        )}
        {isReadOnly && (
          <span className="flex items-center gap-0.5 rounded-md bg-primary/10 px-1.5 py-0.5 text-[10.5px] font-medium text-primary">
            <ShieldCheck className="size-3" />
            {t('Read-only')}
          </span>
        )}
        {isWorktree && (
          <span className="flex items-center gap-0.5 rounded-md bg-muted px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground">
            <GitBranch className="size-3" />
            WT
          </span>
        )}
        {!isReadOnly && <WorkerModePicker workerId={worker.id} modeId={worker.modeId} modes={workerModes} />}
        {hasDiff && diff && (
          <span className="flex items-center gap-1 font-mono text-[10.5px]">
            <span className="text-success">+{diff.additions}</span>
            <span className="text-destructive">−{diff.deletions}</span>
          </span>
        )}

        <div className="ml-auto flex shrink-0 items-center gap-1">
          <span className="mr-0.5 flex items-center">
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
              className="h-6 px-2 text-[11.5px]"
              onClick={() => {
                const reply = lastAssistantReply(worker.id)
                sendWorkerFeedbackToParent(parentId, worker, reply, !embedded)
              }}
            >
              <MessageSquareReply className="size-3" />
              {lineage?.role === 'reviewer' ? t('Send to fix') : t('Quote to main')}
            </Button>
          )}
          {canApply && (
            <Button
              size="sm"
              className="h-6 px-2 text-[11.5px]"
              disabled={applying}
              onClick={async () => {
                setApplying(true)
                await applyWorkerChanges(worker, false)
                setApplying(false)
              }}
            >
              <Check className="size-3" />
              {t('Apply changes')}
            </Button>
          )}
          {lineage?.appliedAt && (
            <span className="flex items-center gap-0.5 text-[11px] font-medium text-success">
              <Check className="size-3" />
              {t('Applied')}
            </span>
          )}
          {running ? (
            <Button size="sm" variant="outline" className="h-6 px-2 text-[11.5px]" onClick={() => stopAgent(worker.id)}>
              <Square className="size-2.5" />
              {t('Stop')}
            </Button>
          ) : (
            <Button
              size="icon"
              variant="ghost"
              className="size-6 text-muted-foreground hover:text-(--danger)"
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
      <div className={cn('mx-auto w-full', embedded ? 'px-3 pb-3' : 'max-w-[var(--content-width,868px)] px-6 pb-4')}>
        {worker.pending[0] && (
          <PermissionCard key={worker.pending[0].id} agentId={worker.id} permission={worker.pending[0]} />
        )}
        <div className="flex items-center gap-1.5 rounded-xl border bg-card px-2.5 py-1 shadow-sm focus-within:border-primary/60">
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
            className="h-7 min-w-0 flex-1 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground"
          />
          <Button
            size="sm"
            className="h-6 px-2.5 text-[11.5px]"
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
