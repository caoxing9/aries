// Universal side-by-side comparison modal for 2–3 supervised workers under a
// parent conversation: renders provider/model/routeReason metadata, rendered
// Markdown replies, produced artifacts or git diff stats (+ clickable diff
// preview), and 1-click Send to main / Forward / Publish / Apply / Copy actions.

import {
  AlertTriangle,
  BookmarkPlus,
  Check,
  Columns2,
  Copy,
  ExternalLink,
  FileDiff,
  FileText,
  FolderOutput,
  Forward,
  GitBranch,
  Loader2,
  MessageSquareReply,
  Route,
  ShieldCheck,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { t, tf, useZh } from '@/i18n'
import { type Agent, isRunning, supervisedWorkersOf } from '@aries/core/model'
import { conversationTitle } from '@aries/core/sidebar'
import { cn } from '@/lib/utils'
import { loadTimeline, notify, useApp } from '@/store/app'
import { Mark } from '../composer/marks'
import { Spark } from '../shell/StatusMark'
import { StatusDot } from '../StatusDot'
import { Markdown } from '../timeline/Markdown'
import { useElapsed, workerActivitySummary } from './activity'
import {
  applyWorkerChanges,
  closeWorkersCompare,
  openForwardWorkerDialog,
  openWorkerDiffDialog,
  openWorkerView,
  pickDefaultCompareWorkers,
  publishBoardItem,
  sendWorkerFeedbackToParent,
  toggleCompareWorker,
  useOrchestration,
  type WorkersCompareDialogState,
} from './store'

function CompareColumn({ parent, worker }: { parent: Agent; worker: Agent }) {
  const timeline = useApp((s) => s.timelines[worker.id])
  const providers = useApp((s) => s.providers)
  const [applying, setApplying] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [published, setPublished] = useState(false)

  const running = isRunning(worker)
  const waiting = worker.pending.length > 0
  const activeRun = running && !waiting
  const elapsed = useElapsed(activeRun, worker.lastUserMessageAt || worker.createdAt)
  const activity = useMemo(() => workerActivitySummary(worker, timeline?.items), [worker, timeline?.items])

  const latestReply = useMemo(() => {
    const items = timeline?.items ?? []
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]
      if (it.kind === 'assistant' && it.text.trim()) return it.text.trim()
    }
    return ''
  }, [timeline?.items])

  const lastError = useMemo(() => {
    if (worker.status !== 'error') return ''
    const items = timeline?.items ?? []
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]
      if (it.kind === 'error' && it.message.trim()) return it.message.trim()
    }
    return t('Last turn failed')
  }, [timeline?.items, worker.status])

  const lineage = worker.lineage
  const providerLabel = providers.find((p) => p.id === worker.provider)?.label ?? worker.provider
  const isReadOnly = lineage?.isolation === 'shared-readonly'
  const isWorktree = lineage?.isolation === 'worktree'
  const isIsolatedDir = lineage?.isolation === 'isolated-dir'
  const diff = lineage?.diffStat
  const artifacts = lineage?.artifacts ?? []
  const hasDiff = !!diff && (diff.additions > 0 || diff.deletions > 0 || diff.files.length > 0)
  const canPreviewDiff = isWorktree && !lineage?.worktreeRemoved && hasDiff
  const canApplyDiff = isWorktree && !running && !lineage?.worktreeRemoved && !lineage?.appliedAt && hasDiff
  const canCopyArtifacts =
    isIsolatedDir && !running && !lineage?.worktreeRemoved && !lineage?.appliedAt && artifacts.length > 0

  const dot = waiting ? 'needs-you' : running ? 'running' : worker.status === 'error' ? 'failed' : 'done'

  const handleApply = async () => {
    if (applying) return
    setApplying(true)
    await applyWorkerChanges(worker, false)
    setApplying(false)
  }

  const handlePublish = async () => {
    if (!latestReply || publishing) return
    setPublishing(true)
    const item = await publishBoardItem(worker, {
      title: lineage?.label || worker.title || `${providerLabel} note`,
      kind: lineage?.role === 'reviewer' ? 'verdict' : 'note',
      content: latestReply,
    })
    setPublishing(false)
    if (item) {
      setPublished(true)
      setTimeout(() => setPublished(false), 2500)
    }
  }

  return (
    <div
      className="flex min-h-0 flex-col overflow-hidden rounded-xl border bg-card/60"
      data-testid={`compare-column-${worker.id}`}
    >
      {/* Column header */}
      <div className="flex shrink-0 flex-col gap-1.5 border-b bg-muted/25 px-3 py-2.5">
        <div className="flex items-center gap-1.5">
          {activeRun ? <Spark size={12} /> : <StatusDot status={dot} />}
          <Mark provider={worker.provider} size={15} />
          <button
            type="button"
            onClick={() => {
              openWorkerView(parent.id, worker.id)
              closeWorkersCompare()
            }}
            className="flex min-w-0 flex-1 items-center gap-1 text-left hover:underline"
            title={t('Open')}
          >
            <span className="truncate text-[13px] font-semibold text-foreground">
              {lineage?.label || conversationTitle(worker)}
            </span>
            <ExternalLink className="size-3 shrink-0 text-muted-foreground opacity-70" />
          </button>
          {activeRun && elapsed && (
            <span className="shrink-0 font-mono text-[11px] text-primary tabular-nums">{elapsed}</span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1">
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground">
            {worker.model || providerLabel}
          </span>
          {isReadOnly && (
            <span className="flex items-center gap-0.5 rounded bg-primary/10 px-1.5 py-0.5 text-[10.5px] font-medium text-primary">
              <ShieldCheck className="size-2.5" />
              {t('Read-only')}
            </span>
          )}
          {isWorktree && (
            <span className="flex items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground">
              <GitBranch className="size-2.5" />
              WT
            </span>
          )}
          {isIsolatedDir && (
            <span className="flex items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 text-[10.5px] text-muted-foreground">
              <FolderOutput className="size-2.5" />
              {t('Isolated')}
            </span>
          )}
          {lineage?.appliedAt && (
            <span className="flex items-center gap-0.5 rounded bg-(--ok)/12 px-1.5 py-0.5 text-[10.5px] font-medium text-(--ok)">
              <Check className="size-2.5" />
              {t('Applied')}
            </span>
          )}
          {lineage?.routeReason && (
            <span
              className="flex max-w-full items-center gap-0.5 truncate rounded bg-primary/8 px-1.5 py-0.5 text-[10.5px] text-primary"
              title={lineage.routeReason}
              data-testid="compare-route-reason"
            >
              <Route className="size-2.5 shrink-0" />
              <span className="truncate">{lineage.routeReason}</span>
            </span>
          )}
        </div>
      </div>

      {/* Scrollable reply body */}
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-3.5 py-3">
        {latestReply ? (
          <Markdown text={latestReply} className="text-[12.5px] leading-relaxed" />
        ) : running ? (
          <div className="flex items-center gap-2 py-6 text-[12.5px] text-muted-foreground">
            <Loader2 className="size-4 shrink-0 animate-spin text-primary" />
            <span className="truncate">{activity}</span>
          </div>
        ) : lastError ? (
          <div className="flex items-start gap-2 rounded-lg border border-(--danger)/30 bg-(--danger)/8 px-2.5 py-2 text-[12px] text-(--danger)">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <span className="break-words">{lastError}</span>
          </div>
        ) : (
          <p className="py-6 text-center text-[12.5px] text-muted-foreground">{t('No output yet')}</p>
        )}
      </div>

      {/* Diff / Artifact summary strip */}
      {(hasDiff || artifacts.length > 0) && (
        <div className="flex shrink-0 flex-col gap-1 border-t bg-muted/20 px-3 py-2 text-[11.5px]">
          {hasDiff && diff && (
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 font-mono text-[11px] tabular-nums">
                <span className="text-success">+{diff.additions}</span>
                <span className="text-destructive">−{diff.deletions}</span>
                <span className="text-muted-foreground">
                  · {tf(diff.files.length === 1 ? '{} file' : '{} files', diff.files.length)}
                </span>
              </span>
              {canPreviewDiff && (
                <button
                  type="button"
                  onClick={() => openWorkerDiffDialog(worker)}
                  className="flex items-center gap-1 rounded-md border bg-background px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-accent"
                  data-testid={`compare-preview-diff-${worker.id}`}
                >
                  <FileDiff className="size-3" />
                  {t('Preview diff')}
                </button>
              )}
            </div>
          )}
          {artifacts.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              <FolderOutput className="size-3 shrink-0 text-primary" />
              <span className="font-medium text-foreground">
                {tf(artifacts.length === 1 ? 'Produced {} file' : 'Produced {} files', artifacts.length)}
              </span>
              {artifacts.slice(0, 3).map((art) => (
                <span
                  key={art.relativePath}
                  className="inline-flex max-w-36 items-center gap-1 truncate rounded bg-background px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground"
                  title={art.relativePath}
                >
                  <FileText className="size-2.5 shrink-0" />
                  <span className="truncate">{art.relativePath}</span>
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Column footer 1-click actions */}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-t bg-card/80 px-2.5 py-2">
        <Button
          size="sm"
          variant="secondary"
          className="h-6 px-2 text-[11px]"
          disabled={running || !latestReply}
          onClick={() => {
            sendWorkerFeedbackToParent(parent.id, worker, latestReply, false)
            closeWorkersCompare()
          }}
        >
          <MessageSquareReply className="size-3" />
          {t('Send to main')}
        </Button>
        <Button
          size="sm"
          variant="secondary"
          className="h-6 px-2 text-[11px]"
          disabled={running || (!latestReply && artifacts.length === 0)}
          onClick={() => {
            closeWorkersCompare()
            openForwardWorkerDialog(parent, worker, latestReply)
          }}
        >
          <Forward className="size-3" />
          {t('Forward…')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
          disabled={running || !latestReply || publishing}
          title={t('Publish to board')}
          onClick={() => void handlePublish()}
        >
          {publishing ? (
            <Loader2 className="size-3 animate-spin" />
          ) : published ? (
            <Check className="size-3 text-success" />
          ) : (
            <BookmarkPlus className="size-3" />
          )}
          {t('Publish')}
        </Button>
        <span className="flex-1" />
        {canApplyDiff ? (
          <Button size="sm" className="h-6 px-2 text-[11px]" disabled={applying} onClick={() => void handleApply()}>
            {applying ? <Loader2 className="size-3 animate-spin" /> : <Check className="size-3" />}
            {t('Apply')}
          </Button>
        ) : canCopyArtifacts ? (
          <Button size="sm" className="h-6 px-2 text-[11px]" disabled={applying} onClick={() => void handleApply()}>
            {applying ? <Loader2 className="size-3 animate-spin" /> : <Copy className="size-3" />}
            {t('Copy to workspace')}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="outline"
            className="h-6 px-2 text-[11px]"
            disabled={!latestReply}
            onClick={() => {
              void navigator.clipboard.writeText(latestReply)
              notify(t('Copied'))
            }}
          >
            <Copy className="size-3" />
            {t('Copy reply')}
          </Button>
        )}
      </div>
    </div>
  )
}

function WorkersCompareDialogBody({ state }: { state: WorkersCompareDialogState }) {
  const agents = useApp((s) => s.agents)
  const parent = agents[state.parentId]
  const workers = useMemo(() => supervisedWorkersOf(agents, state.parentId), [agents, state.parentId])

  const [selectedIds, setSelectedIds] = useState<string[]>(() => {
    if (state.workerIds && state.workerIds.length > 0) {
      const valid = state.workerIds.filter((id) => workers.some((w) => w.id === id))
      if (valid.length > 0) return valid.slice(0, 3)
    }
    return pickDefaultCompareWorkers(workers, 3)
  })

  // Keep selectedIds synced if a worker gets archived while the dialog is open.
  const visibleWorkers = useMemo(() => {
    const map = new Map(workers.map((w) => [w.id, w]))
    const picked = selectedIds.map((id) => map.get(id)).filter((w): w is Agent => !!w)
    return picked.length > 0 ? picked : workers.slice(0, 3)
  }, [selectedIds, workers])

  // Lazily load timelines for every displayed comparison column.
  const visibleKey = visibleWorkers.map((w) => w.id).join('\0')
  useEffect(() => {
    const ids = visibleKey ? visibleKey.split('\0') : []
    const timelines = useApp.getState().timelines
    for (const id of ids) {
      if (!timelines[id]) void loadTimeline(id)
    }
  }, [visibleKey])

  if (!parent) return null

  const gridCols =
    visibleWorkers.length >= 3 ? 'grid-cols-3' : visibleWorkers.length === 2 ? 'grid-cols-2' : 'grid-cols-1'

  return (
    <Dialog open onOpenChange={(open) => !open && closeWorkersCompare()}>
      <DialogContent
        className="flex h-[84vh] w-[92vw] max-w-[1260px] flex-col gap-0 overflow-hidden p-0"
        data-testid="workers-compare-dialog"
      >
        <DialogHeader className="flex-row flex-wrap items-center gap-2 border-b px-4 py-3 pr-10">
          <Columns2 className="size-4 shrink-0 text-primary" />
          <DialogTitle className="text-[14.5px] font-semibold">{t('Compare workers')}</DialogTitle>
          <DialogDescription className="text-[12px] text-muted-foreground">
            {t('Select up to 3 workers to compare side by side')}
          </DialogDescription>
        </DialogHeader>

        {/* Worker selector pill bar */}
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b bg-muted/20 px-4 py-2">
          {workers.map((w) => {
            const active = visibleWorkers.some((v) => v.id === w.id)
            const running = isRunning(w)
            const dot = w.pending.length ? 'needs-you' : running ? 'running' : w.status === 'error' ? 'failed' : 'done'
            return (
              <button
                key={w.id}
                type="button"
                aria-pressed={active}
                onClick={() => setSelectedIds((prev) => toggleCompareWorker(prev, w.id, 3))}
                className={cn(
                  'flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-[12px] transition-colors',
                  active
                    ? 'border-primary/60 bg-primary/10 font-medium text-foreground'
                    : 'border-border bg-background/70 text-muted-foreground hover:bg-accent hover:text-foreground',
                )}
              >
                <StatusDot status={dot} />
                <Mark provider={w.provider} size={13} />
                <span className="max-w-36 truncate">{w.lineage?.label || conversationTitle(w)}</span>
                {active && <Check className="size-3 text-primary" />}
              </button>
            )
          })}
        </div>

        {/* Multi-column comparison grid */}
        <div className={cn('grid min-h-0 flex-1 gap-3 overflow-hidden p-3.5', gridCols)}>
          {visibleWorkers.map((w) => (
            <CompareColumn key={w.id} parent={parent} worker={w} />
          ))}
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function WorkersCompareDialog() {
  useZh()
  const state = useOrchestration((s) => s.compareDialog)
  if (!state) return null
  return <WorkersCompareDialogBody key={`${state.parentId}:${(state.workerIds ?? []).join(',')}`} state={state} />
}
