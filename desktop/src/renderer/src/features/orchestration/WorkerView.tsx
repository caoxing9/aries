// Interactive view for an Aries-managed supervised worker (reviewer, `/btw` side chat,
// or delegated worktree worker). Shown side-by-side inside the right Explorer workspace
// (`embedded`) on normal screens, with a full-pane fallback on narrow screens.

import {
  AlertTriangle,
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronDown,
  Copy,
  Ellipsis,
  FileDiff,
  FileText,
  FolderOutput,
  Loader2,
  MessageSquareReply,
  RotateCw,
  Square,
  Trash2,
  X,
} from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { t, tf, useZh } from '@/i18n'
import { formatModelDisplay } from '@aries/core/mentions'
import {
  type Agent,
  isRunning,
  isWorkerActionableForApply,
  type WorkerArtifact,
  workerExecutionReason,
  workerOutcome,
} from '@aries/core/model'
import { workerOrigin } from '@aries/core/subagents'
import { cn } from '@/lib/utils'
import { client, loadTimeline, setAgentMode, stopAgent, upsertAgent, useApp } from '@/store/app'
import { Mark } from '../composer/marks'
import { StatusDot } from '../StatusDot'
import { TimelineActionsContext } from '../conversation/MessageActions'
import { Markdown } from '../timeline/Markdown'
import { Timeline } from '../timeline/Timeline'
import { PermissionCard } from '../agent/PermissionCard'
import { ChildOriginBadge } from './ChildOrigin'
import {
  applyWorkerChanges,
  cleanupWorker,
  closeWorkerView,
  lastAssistantReply,
  openWorkerDiffDialog,
  sendToWorker,
  sendWorkerFeedbackToParent,
} from './store'

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function WorkerArtifactsStrip({
  worker,
  artifacts,
  running,
  canCopy,
}: {
  worker: Agent
  artifacts: WorkerArtifact[]
  running: boolean
  canCopy: boolean
}) {
  const [expanded, setExpanded] = useState(true)
  const [selected, setSelected] = useState<Set<string>>(() => new Set(artifacts.map((a) => a.relativePath)))
  const [previewPath, setPreviewPath] = useState<string | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewContent, setPreviewContent] = useState('')
  const [previewTruncated, setPreviewTruncated] = useState(false)
  const [previewBinary, setPreviewBinary] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [copying, setCopying] = useState(false)
  const [conflictError, setConflictError] = useState<string | null>(null)

  const artifactKey = artifacts.map((a) => a.relativePath).join('\0')
  const appliedPathKey = (worker.lineage?.appliedPaths ?? []).join('\0')
  const appliedPathSet = useMemo(() => new Set(appliedPathKey ? appliedPathKey.split('\0') : []), [appliedPathKey])
  useEffect(() => {
    const all = artifactKey ? artifactKey.split('\0') : []
    const already = new Set(appliedPathKey ? appliedPathKey.split('\0') : [])
    const unapplied = all.filter((p) => !already.has(p))
    setSelected(new Set(unapplied.length > 0 ? unapplied : all))
  }, [artifactKey, appliedPathKey])

  const openPreview = (relPath: string) => {
    if (previewPath === relPath) {
      setPreviewPath(null)
      return
    }
    setPreviewPath(relPath)
    setPreviewLoading(true)
    setPreviewError(null)
    client
      .request('agent.worker.artifacts.request', { workerId: worker.id, path: relPath }, 30_000)
      .then((payload) => {
        const file = payload.file as { content?: string; truncated?: boolean; isBinary?: boolean } | undefined
        setPreviewContent(typeof file?.content === 'string' ? file.content : '')
        setPreviewTruncated(file?.truncated === true)
        setPreviewBinary(file?.isBinary === true)
      })
      .catch((err) => setPreviewError((err as Error).message))
      .finally(() => setPreviewLoading(false))
  }

  const toggle = (path: string) => {
    setConflictError(null)
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const copyFiles = async (overwrite = false) => {
    if (copying || selected.size === 0 || running) return
    setCopying(true)
    setConflictError(null)
    const paths = Array.from(selected)
    const res = await applyWorkerChanges(worker, false, paths, overwrite)
    setCopying(false)
    if (!res.ok && res.error) {
      setConflictError(res.error)
    }
  }

  return (
    <div className="shrink-0 border-t bg-muted/25 px-3.5 py-2.5" data-testid="worker-artifacts-strip">
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[12.5px] font-medium text-foreground"
        >
          <ChevronDown
            className={cn('size-3.5 text-muted-foreground transition-transform', !expanded && '-rotate-90')}
          />
          <FolderOutput className="size-3.5 text-primary" />
          <span>{tf(artifacts.length === 1 ? 'Produced {} file' : 'Produced {} files', artifacts.length)}</span>
        </button>
        {!running && canCopy && (
          <Button
            size="sm"
            className="h-7 px-2.5 text-[12px]"
            disabled={copying || selected.size === 0}
            onClick={() => void copyFiles(false)}
          >
            {copying ? <Loader2 className="size-3.5 animate-spin" /> : <Copy className="size-3.5" />}
            {selected.size === artifacts.length
              ? t('Copy to workspace')
              : tf(selected.size === 1 ? 'Copy {} file' : 'Copy {} files', selected.size)}
          </Button>
        )}
      </div>

      {conflictError && (
        <div className="mt-2 flex items-center gap-2 rounded-lg border border-(--dot-warning)/40 bg-(--warn)/10 px-2.5 py-1.5 text-[12px] text-foreground">
          <AlertTriangle className="size-3.5 shrink-0 text-(--warn)" />
          <span className="min-w-0 flex-1 truncate" title={conflictError}>
            {conflictError}
          </span>
          <Button
            size="sm"
            variant="secondary"
            className="h-6 shrink-0 px-2 text-[11px]"
            disabled={copying}
            onClick={() => void copyFiles(true)}
          >
            {t('Overwrite')}
          </Button>
        </div>
      )}

      {expanded && (
        <div className="mt-2 flex flex-col gap-1.5">
          <div className="scroll-thin max-h-44 overflow-y-auto rounded-lg border bg-background/80 p-1">
            {artifacts.map((art) => {
              const active = previewPath === art.relativePath
              const isApplied = appliedPathSet.has(art.relativePath)
              return (
                <div
                  key={art.relativePath}
                  className={cn(
                    'flex items-center gap-2 rounded px-2 py-1.5 text-[12px] transition-colors hover:bg-accent/60',
                    active && 'bg-accent',
                  )}
                >
                  <input
                    type="checkbox"
                    checked={selected.has(art.relativePath)}
                    onChange={() => toggle(art.relativePath)}
                    aria-label={art.relativePath}
                    className="size-3.5 shrink-0 accent-primary"
                  />
                  <button
                    type="button"
                    onClick={() => openPreview(art.relativePath)}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                  >
                    <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate font-mono text-foreground">{art.relativePath}</span>
                    {isApplied && (
                      <span className="shrink-0 rounded bg-(--ok)/12 px-1.5 py-0 text-[10px] font-medium text-(--ok)">
                        {t('Applied')}
                      </span>
                    )}
                    <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                      {formatSize(art.sizeBytes)}
                    </span>
                  </button>
                </div>
              )
            })}
          </div>

          {previewPath && (
            <div className="rounded-lg border bg-background">
              <div className="flex items-center justify-between border-b px-3 py-1.5 text-[11.5px] text-muted-foreground">
                <span className="truncate font-mono">{previewPath}</span>
                <button
                  type="button"
                  aria-label={t('Close')}
                  onClick={() => setPreviewPath(null)}
                  className="rounded p-0.5 hover:bg-accent hover:text-foreground"
                >
                  <X className="size-3.5" />
                </button>
              </div>
              <div className="scroll-thin max-h-64 overflow-y-auto p-3">
                {previewLoading ? (
                  <span className="text-[12px] text-muted-foreground">{t('Loading…')}</span>
                ) : previewError ? (
                  <span className="text-[12px] text-(--danger)">{previewError}</span>
                ) : previewBinary ? (
                  <span className="text-[12px] text-muted-foreground">
                    {t('Binary file cannot be previewed inline')}
                  </span>
                ) : previewContent ? (
                  <>
                    {previewPath.endsWith('.md') ? (
                      <Markdown text={previewContent} className="text-[12.5px] leading-relaxed" />
                    ) : (
                      <pre className="selectable font-mono text-[12px] leading-relaxed whitespace-pre-wrap break-words text-foreground">
                        {previewContent}
                      </pre>
                    )}
                    {previewTruncated && (
                      <p className="mt-2 text-[11px] text-muted-foreground">{t('Preview truncated')}</p>
                    )}
                  </>
                ) : (
                  <span className="text-[12px] text-muted-foreground">{t('Empty file')}</span>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export function WorkerView({
  parentId,
  workerId,
  embedded = false,
  siblingNav,
}: {
  parentId: string
  workerId: string
  /** True when mounted inside the right-hand Explorer workspace beside the main conversation. */
  embedded?: boolean
  /** Compact inline sibling switcher rendered on the right of the header bar. */
  siblingNav?: ReactNode
}) {
  useZh()
  const worker = useApp((s) => s.agents[workerId])
  const parent = useApp((s) => s.agents[parentId])
  const timeline = useApp((s) => s.timelines[workerId])
  const providers = useApp((s) => s.providers)
  const [replyText, setReplyText] = useState('')
  const [sending, setSending] = useState(false)
  const [applying, setApplying] = useState(false)
  const [composerOpen, setComposerOpen] = useState(false)
  const inputRef = useRef<HTMLTextAreaElement>(null)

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
  const { latestReply, initialPrompt } = useMemo(() => {
    const items = timeline?.items ?? []
    let reply = ''
    let prompt = ''
    for (let i = 0; i < items.length; i++) {
      const it = items[i]
      if (!prompt && it.kind === 'user' && it.source !== 'orchestration' && it.text.trim()) {
        prompt = it.text.trim()
      }
      if (it.kind === 'assistant' && it.text.trim()) {
        reply = it.text.trim()
      }
    }
    return { latestReply: reply, initialPrompt: prompt }
  }, [timeline?.items])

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
  const modelDisplay = formatModelDisplay(worker.provider, worker.model, providers)
  const modelTooltip = [
    modelDisplay,
    lineage?.routeReason,
    lineage?.role === 'side' && lineage.contextMode === 'fork'
      ? t('Forked from parent conversation')
      : lineage?.role === 'side' && lineage.contextMode === 'brief'
        ? t('Carries parent conversation context summary')
        : undefined,
  ]
    .filter(Boolean)
    .join(' · ')
  const workerModes = worker.modes.length ? worker.modes : (providerObj?.modes ?? [])
  const isReadOnly = lineage?.isolation === 'shared-readonly'
  const isWorktree = lineage?.isolation === 'worktree'
  const isIsolatedDir = lineage?.isolation === 'isolated-dir'
  const diff = lineage?.diffStat
  const artifacts = lineage?.artifacts ?? []
  const hasDiff = !!diff && (diff.additions > 0 || diff.deletions > 0 || diff.files.length > 0)
  const canPreviewDiff = isWorktree && !lineage?.worktreeRemoved && hasDiff
  const canApply = isWorktree && isWorkerActionableForApply(worker, parent)
  const outcome = workerOutcome(worker)
  const canChangeModeLive = worker.workerState?.capabilities?.canChangeModeLive ?? !isReadOnly
  const canRetry =
    !running &&
    (outcome === 'failed' ||
      (outcome === 'interrupted' && worker.workerState?.capabilities?.canRetrySamePolicy === true))
  const executionReason = workerExecutionReason(worker)
  const showFollowUpComposer = composerOpen || lineage?.role === 'side' || replyText.length > 0
  const canSendBack =
    !running &&
    outcome !== 'interrupted' &&
    outcome !== 'failed' &&
    (lineage?.role === 'reviewer' || lineage?.role === 'side' || lineage?.role === 'worker')
  const showActionBar = canApply || canPreviewDiff || canRetry || (!canApply && canSendBack) || !!lineage?.appliedAt
  const hasMoreMenuItems = (canSendBack && canApply) || (canChangeModeLive && workerModes.length > 0) || !running
  const pickMode = (id: string) => {
    const existing = useApp.getState().agents[worker.id]
    if (existing) upsertAgent({ ...existing, modeId: id })
    setAgentMode(worker.id, id)
  }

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
      {/* Sleek 1-line header (expands to a single quiet action strip ONLY when actionable) */}
      <div className="flex shrink-0 flex-col border-b bg-card/30">
        <div className={cn('flex h-10 items-center gap-1.5', embedded ? 'px-3' : 'px-5')}>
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
          <Mark provider={worker.provider} size={15} />
          <span
            className="min-w-0 truncate text-[13px] font-semibold text-foreground"
            title={lineage?.label || worker.title}
          >
            {lineage?.label || worker.title}
          </span>
          <ChildOriginBadge badge={workerOrigin(worker, parent?.provider).badge} />
          {!embedded && (
            <span
              className="hidden min-w-0 shrink truncate text-[12px] text-(--fg-faint) sm:inline"
              title={modelTooltip || undefined}
            >
              · {modelDisplay}
            </span>
          )}
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            {!running && (
              <StatusDot
                status={
                  worker.pending.length || outcome === 'interrupted'
                    ? 'needs-you'
                    : outcome === 'failed'
                      ? 'failed'
                      : 'done'
                }
              />
            )}
            {siblingNav}
            {running && (
              <Button
                size="sm"
                variant="outline"
                className="h-6 px-2 text-[11.5px]"
                onClick={() => stopAgent(worker.id)}
              >
                <Square className="size-2.5" />
                {t('Stop')}
              </Button>
            )}
            {hasMoreMenuItems && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="-mr-1 size-6 text-muted-foreground hover:text-foreground"
                    title={t('More')}
                    aria-label={t('More')}
                  >
                    <Ellipsis className="size-3.5" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" sideOffset={4} className="min-w-48 p-1">
                  {canSendBack && canApply && (
                    <DropdownMenuItem
                      onSelect={() => {
                        const reply = latestReply || lastAssistantReply(worker.id)
                        sendWorkerFeedbackToParent(parentId, worker, reply, !embedded)
                      }}
                      className="flex items-center gap-2 px-2 py-1.5 text-[12.5px]"
                    >
                      <MessageSquareReply className="size-3.5 text-muted-foreground" />
                      <span>{lineage?.role === 'reviewer' ? t('Send to fix') : t('Quote to main')}</span>
                    </DropdownMenuItem>
                  )}
                  {canChangeModeLive && workerModes.length > 0 && (
                    <>
                      <DropdownMenuLabel className="px-2 pt-1.5 pb-1 text-[11px] font-medium text-muted-foreground">
                        {t('Permissions')}
                      </DropdownMenuLabel>
                      {workerModes.map((m) => {
                        const activeMode = (worker.modeId ?? workerModes[0]?.id) === m.id
                        return (
                          <DropdownMenuItem
                            key={m.id}
                            onSelect={() => pickMode(m.id)}
                            className="flex items-center gap-2 px-2 py-1.5 text-[12.5px]"
                          >
                            <span className="min-w-0 flex-1 truncate">{t(m.label)}</span>
                            {activeMode && <Check className="size-3.5 shrink-0 text-primary" />}
                          </DropdownMenuItem>
                        )
                      })}
                    </>
                  )}
                  {!running && (
                    <DropdownMenuItem
                      onSelect={() => void cleanupWorker(worker.id)}
                      className="flex items-center gap-2 px-2 py-1.5 text-[12.5px] text-(--danger) focus:text-(--danger)"
                    >
                      <Trash2 className="size-3.5" />
                      <span>{t('Archive worker')}</span>
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </span>
        </div>

        {/* Single quiet action strip shown ONLY when there are changes to apply, a retry, or a reply to quote */}
        {showActionBar && (
          <div
            className={cn(
              'flex h-8 items-center gap-2 border-t border-border/50 text-[12px]',
              embedded ? 'px-3' : 'px-5',
            )}
          >
            {hasDiff && diff && (
              <button
                type="button"
                disabled={!canPreviewDiff}
                onClick={() => canPreviewDiff && openWorkerDiffDialog(worker)}
                title={t('Preview diff')}
                className={cn(
                  'flex items-center gap-1 rounded px-1 py-0.5 font-mono text-[11.5px] tabular-nums',
                  canPreviewDiff && 'hover:bg-accent',
                )}
              >
                <span className="text-(--ok)">+{diff.additions}</span>
                {diff.deletions > 0 && <span className="text-(--danger)">−{diff.deletions}</span>}
              </button>
            )}
            {lineage?.appliedAt ? (
              <span className="flex items-center gap-1 text-[11.5px] text-(--ok)">
                <Check className="size-3" />
                {t('Applied')}
              </span>
            ) : isWorktree ? (
              <span
                className="truncate text-[11.5px] text-(--fg-faint)"
                title={lineage?.fromDirty ? t('Dirty snapshot baseline') : lineage?.worktreeBranch}
              >
                {lineage?.worktreeBranch || t('Worktree')}
              </span>
            ) : isReadOnly ? (
              <span className="text-[11.5px] text-(--fg-faint)">{t('Read-only')}</span>
            ) : null}

            <div className="ml-auto flex shrink-0 items-center gap-1.5">
              {canRetry && (
                <Button
                  size="sm"
                  variant="secondary"
                  className="h-6 px-2 text-[11.5px]"
                  disabled={sending}
                  onClick={() => {
                    setSending(true)
                    void sendToWorker(worker.id, initialPrompt || t('Retry the interrupted subtask cleanly.')).finally(
                      () => setSending(false),
                    )
                  }}
                  data-testid="worker-retry-btn"
                >
                  <RotateCw className="size-3" />
                  {t('Retry')}
                </Button>
              )}
              {!canApply && canSendBack && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2 text-[11.5px] text-muted-foreground hover:text-foreground"
                  onClick={() => {
                    const reply = latestReply || lastAssistantReply(worker.id)
                    sendWorkerFeedbackToParent(parentId, worker, reply, !embedded)
                  }}
                >
                  <MessageSquareReply className="size-3" />
                  {lineage?.role === 'reviewer' ? t('Send to fix') : t('Quote to main')}
                </Button>
              )}
              {canPreviewDiff && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2 text-[11.5px] text-muted-foreground hover:text-foreground"
                  onClick={() => openWorkerDiffDialog(worker)}
                  data-testid="worker-preview-diff-btn"
                >
                  <FileDiff className="size-3" />
                  {t('Diff')}
                </Button>
              )}
              {canApply && (
                <Button
                  size="sm"
                  className="h-6 px-2.5 text-[11.5px]"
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
            </div>
          </div>
        )}
      </div>

      {/* Live streaming timeline */}
      <TimelineActionsContext.Provider value={actions}>
        <div className="relative flex min-h-0 flex-1 flex-col">
          <Timeline agentId={worker.id} timeline={timeline} running={running} />
        </div>
      </TimelineActionsContext.Provider>

      {/* Non-git isolated-dir produced artifacts preview & copy bar */}
      {isIsolatedDir && artifacts.length > 0 && (
        <WorkerArtifactsStrip
          worker={worker}
          artifacts={artifacts}
          running={running}
          canCopy={isWorkerActionableForApply(worker, parent)}
        />
      )}

      {/* Bottom permissions + OpenCode/T3/Emdash-style 32px status bar (expands composer on demand) */}
      <div
        className={cn(
          'mx-auto w-full',
          embedded ? 'px-3.5 pt-2 pb-3' : 'max-w-[var(--content-width,868px)] px-6 pt-2 pb-4',
        )}
      >
        {worker.pending[0] && (
          <PermissionCard key={worker.pending[0].id} agentId={worker.id} permission={worker.pending[0]} />
        )}
        {showFollowUpComposer ? (
          // The main composer's card: one line until there is more to say.
          <div
            data-testid="worker-composer"
            className="flex cursor-text items-end gap-1 rounded-(--composer-radius) border border-border bg-card p-2 shadow-sm"
            onMouseDown={(e) => {
              if ((e.target as HTMLElement).closest('button, textarea')) return
              e.preventDefault()
              inputRef.current?.focus()
            }}
          >
            {/* Sized by CSS, not measured: the panel is still sliding open when this mounts. */}
            <textarea
              ref={inputRef}
              rows={1}
              value={replyText}
              onChange={(e) => setReplyText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void sendFollowUp()
                }
              }}
              placeholder={tf('Follow up with {}…', providerLabel)}
              className="scroll-thin mx-1.5 field-sizing-content max-h-36 min-h-7 min-w-0 flex-1 resize-none bg-transparent py-1 text-[14px] leading-5 text-foreground outline-none placeholder:text-muted-foreground"
            />
            <button
              type="button"
              aria-label={t('Send')}
              title={t('Send')}
              disabled={!replyText.trim() || sending}
              onClick={() => void sendFollowUp()}
              className="flex size-7 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground transition-colors outline-none hover:bg-primary/90 focus-visible:ring-2 focus-visible:ring-ring/40 disabled:bg-foreground/[0.06] disabled:text-muted-foreground/60"
            >
              {sending ? <Loader2 className="size-3.5 animate-spin" /> : <ArrowUp className="size-4" />}
            </button>
          </div>
        ) : (
          <div
            data-testid="worker-status-bar"
            className="flex h-8 min-w-0 items-center gap-1.5 overflow-hidden rounded-lg border border-border/60 bg-muted/30 px-2.5 text-[12px] text-muted-foreground"
          >
            <Mark provider={worker.provider} size={13} />
            {modelDisplay && (
              <>
                <span className="min-w-0 truncate font-medium text-foreground/85" title={modelTooltip || undefined}>
                  {modelDisplay}
                </span>
                <span className="shrink-0 opacity-45">·</span>
              </>
            )}
            <span
              className={cn(
                'shrink-0',
                outcome === 'interrupted' && 'font-medium text-(--warn)',
                outcome === 'failed' && 'font-medium text-(--danger)',
              )}
            >
              {outcome === 'running'
                ? t('Working')
                : outcome === 'waiting'
                  ? t('Waiting approval')
                  : outcome === 'interrupted'
                    ? executionReason || t('Interrupted')
                    : outcome === 'failed'
                      ? t('Failed')
                      : lineage?.appliedAt
                        ? t('Applied')
                        : lineage?.settledReason === 'merged'
                          ? t('Merged')
                          : t('Completed')}
            </span>
            <div className="ml-auto flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => {
                  setComposerOpen(true)
                  queueMicrotask(() => inputRef.current?.focus())
                }}
                className="rounded-md px-2 py-0.5 text-[11.5px] font-medium text-foreground/80 hover:bg-background hover:text-foreground"
              >
                {t('Ask follow-up')}
              </button>
              {!embedded && (
                <button
                  type="button"
                  onClick={() => closeWorkerView(true)}
                  className="rounded-md px-2 py-0.5 text-[11.5px] text-muted-foreground hover:bg-background hover:text-foreground"
                >
                  {t('Back to main')}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
