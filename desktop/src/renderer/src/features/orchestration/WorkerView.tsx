// Interactive view for an Aries-managed supervised worker (reviewer, `/btw` side chat,
// or delegated worktree worker). Shown side-by-side inside the right Explorer workspace
// (`embedded`) on normal screens, with a full-pane fallback on narrow screens.

import {
  AlertTriangle,
  ArrowLeft,
  BookmarkPlus,
  Check,
  ChevronDown,
  Copy,
  FileDiff,
  FileText,
  FolderOutput,
  Forward,
  GitBranch,
  Loader2,
  MessageSquareReply,
  Route,
  Shield,
  ShieldCheck,
  Square,
  Trash2,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { t, tf, useZh } from '@/i18n'
import { type Agent, isRunning, type Opt, type WorkerArtifact } from '@aries/core/model'
import { cn } from '@/lib/utils'
import { client, loadTimeline, setAgentMode, stopAgent, upsertAgent, useApp } from '@/store/app'
import { Mark } from '../composer/marks'
import { StatusDot } from '../StatusDot'
import { TimelineActionsContext } from '../conversation/MessageActions'
import { Markdown } from '../timeline/Markdown'
import { Timeline } from '../timeline/Timeline'
import { PermissionCard } from '../agent/PermissionCard'
import {
  applyWorkerChanges,
  cleanupWorker,
  closeWorkerView,
  lastAssistantReply,
  openForwardWorkerDialog,
  openWorkerDiffDialog,
  publishBoardItem,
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
          className="flex h-6 shrink-0 items-center gap-1 rounded-md bg-muted px-2 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <Shield className="size-3 shrink-0" />
          <span className="max-w-32 truncate">{t(current.label)}</span>
          <ChevronDown className="size-3 shrink-0 opacity-70" />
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

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function WorkerArtifactsStrip({
  worker,
  artifacts,
  running,
}: {
  worker: Agent
  artifacts: WorkerArtifact[]
  running: boolean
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
        {!running && (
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
}: {
  parentId: string
  workerId: string
  /** True when mounted inside the right-hand Explorer workspace beside the main conversation. */
  embedded?: boolean
}) {
  useZh()
  const worker = useApp((s) => s.agents[workerId])
  const parent = useApp((s) => s.agents[parentId])
  const timeline = useApp((s) => s.timelines[workerId])
  const providers = useApp((s) => s.providers)
  const [replyText, setReplyText] = useState('')
  const [sending, setSending] = useState(false)
  const [applying, setApplying] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [published, setPublished] = useState(false)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 144)}px`
  }, [replyText])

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
  const latestReply = useMemo(() => {
    const items = timeline?.items ?? []
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]
      if (it.kind === 'assistant' && it.text.trim()) return it.text.trim()
    }
    return ''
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
  const workerModes = worker.modes.length ? worker.modes : (providerObj?.modes ?? [])
  const isReadOnly = lineage?.isolation === 'shared-readonly'
  const isWorktree = lineage?.isolation === 'worktree'
  const isIsolatedDir = lineage?.isolation === 'isolated-dir'
  const diff = lineage?.diffStat
  const artifacts = lineage?.artifacts ?? []
  const hasDiff = !!diff && (diff.additions > 0 || diff.deletions > 0 || diff.files.length > 0)
  const canPreviewDiff = isWorktree && !lineage?.worktreeRemoved && hasDiff
  const canApply = isWorktree && !running && !lineage?.worktreeRemoved && !lineage?.appliedAt && hasDiff
  const canSendBack =
    !running && (lineage?.role === 'reviewer' || lineage?.role === 'side' || lineage?.role === 'worker')
  const canForward = !running && !!parent && (!!latestReply || (isIsolatedDir && artifacts.length > 0))
  const canPublish = !running && !!latestReply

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
      {/* Two-tier structured header: title + metadata on top, spacious actions below when needed */}
      <div
        className={cn('flex shrink-0 flex-col gap-2 border-b bg-card/40', embedded ? 'px-3.5 py-2.5' : 'px-5 py-2.5')}
      >
        <div className="flex flex-wrap items-center gap-2">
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
          <span className="min-w-0 flex-1 truncate text-[13.5px] font-semibold text-foreground">
            {lineage?.label || worker.title}
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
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
            {running ? (
              <Button
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-[12px]"
                onClick={() => stopAgent(worker.id)}
              >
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
          </span>
        </div>

        {/* Metadata pills + 1-click actions */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className="rounded-md bg-muted px-2 py-0.5 text-[11px] text-muted-foreground"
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
          <span className="max-w-44 truncate rounded-md bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
            {worker.model || providerLabel}
          </span>
          {lineage?.routeReason && (
            <span
              className="flex max-w-56 items-center gap-1 truncate rounded-md bg-primary/8 px-2 py-0.5 text-[11px] text-primary"
              title={lineage.routeReason}
              data-testid="worker-route-reason"
            >
              <Route className="size-3 shrink-0" />
              <span className="truncate">{lineage.routeReason}</span>
            </span>
          )}
          {isReadOnly && (
            <span className="flex items-center gap-1 rounded-md bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
              <ShieldCheck className="size-3" />
              {t('Read-only')}
            </span>
          )}
          {isWorktree && (
            <span
              className="flex items-center gap-1 rounded-md bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground"
              title={lineage?.fromDirty ? t('Dirty snapshot baseline') : undefined}
            >
              <GitBranch className="size-3" />
              WT
            </span>
          )}
          {isIsolatedDir && (
            <span className="flex items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
              <FolderOutput className="size-3" />
              {t('Isolated')}
            </span>
          )}
          {!isReadOnly && <WorkerModePicker workerId={worker.id} modeId={worker.modeId} modes={workerModes} />}
          {hasDiff && diff && (
            <button
              type="button"
              disabled={!canPreviewDiff}
              onClick={() => canPreviewDiff && openWorkerDiffDialog(worker)}
              title={t('Preview diff')}
              className={cn(
                'flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[11px]',
                canPreviewDiff && 'hover:bg-accent',
              )}
            >
              <span className="text-success">+{diff.additions}</span>
              <span className="text-destructive">−{diff.deletions}</span>
            </button>
          )}
          {lineage?.appliedAt && (
            <span className="flex items-center gap-1 rounded-md bg-(--ok)/12 px-2 py-0.5 text-[11px] font-medium text-(--ok)">
              <Check className="size-3" />
              {t('Applied')}
            </span>
          )}

          {(canSendBack || canForward || canPublish || canPreviewDiff || canApply) && (
            <div className="ml-auto flex flex-wrap items-center gap-1.5">
              {canSendBack && (
                <Button
                  size="sm"
                  variant="secondary"
                  className="h-7 px-2.5 text-[12px]"
                  onClick={() => {
                    const reply = latestReply || lastAssistantReply(worker.id)
                    sendWorkerFeedbackToParent(parentId, worker, reply, !embedded)
                  }}
                >
                  <MessageSquareReply className="size-3.5" />
                  {lineage?.role === 'reviewer' ? t('Send to fix') : t('Quote to main')}
                </Button>
              )}
              {canForward && parent && (
                <Button
                  size="sm"
                  variant="secondary"
                  className="h-7 px-2.5 text-[12px]"
                  title={t('Forward to another model')}
                  onClick={() => openForwardWorkerDialog(parent, worker, latestReply || lastAssistantReply(worker.id))}
                  data-testid="worker-forward-btn"
                >
                  <Forward className="size-3.5" />
                  {t('Forward…')}
                </Button>
              )}
              {canPublish && (
                <Button
                  size="sm"
                  variant="secondary"
                  className="h-7 px-2.5 text-[12px]"
                  disabled={publishing}
                  title={t('Publish to board')}
                  onClick={() => void handlePublish()}
                  data-testid="worker-publish-board-btn"
                >
                  {publishing ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : published ? (
                    <Check className="size-3.5 text-success" />
                  ) : (
                    <BookmarkPlus className="size-3.5" />
                  )}
                  {published ? t('Published') : t('Publish to board')}
                </Button>
              )}
              {canPreviewDiff && (
                <Button
                  size="sm"
                  variant="secondary"
                  className="h-7 px-2.5 text-[12px]"
                  onClick={() => openWorkerDiffDialog(worker)}
                  data-testid="worker-preview-diff-btn"
                >
                  <FileDiff className="size-3.5" />
                  {t('Diff')}
                </Button>
              )}
              {canApply && (
                <Button
                  size="sm"
                  className="h-7 px-2.5 text-[12px]"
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
            </div>
          )}
        </div>
      </div>

      {/* Live streaming timeline */}
      <TimelineActionsContext.Provider value={actions}>
        <div className="relative flex min-h-0 flex-1 flex-col">
          <Timeline agentId={worker.id} timeline={timeline} running={running} />
        </div>
      </TimelineActionsContext.Provider>

      {/* Non-git isolated-dir produced artifacts preview & copy bar */}
      {isIsolatedDir && artifacts.length > 0 && (
        <WorkerArtifactsStrip worker={worker} artifacts={artifacts} running={running} />
      )}

      {/* Bottom permissions + multiline follow-up composer */}
      <div
        className={cn(
          'mx-auto w-full',
          embedded ? 'px-3.5 pt-2 pb-3.5' : 'max-w-[var(--content-width,868px)] px-6 pt-2 pb-4',
        )}
      >
        {worker.pending[0] && (
          <PermissionCard key={worker.pending[0].id} agentId={worker.id} permission={worker.pending[0]} />
        )}
        <div className="flex items-end gap-2 rounded-2xl border bg-card px-3.5 py-2 shadow-sm focus-within:border-primary/60">
          <textarea
            ref={inputRef}
            rows={2}
            value={replyText}
            onChange={(e) => setReplyText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void sendFollowUp()
              }
            }}
            placeholder={tf('Follow up with {}…', providerLabel)}
            className="scroll-thin max-h-36 min-h-[40px] min-w-0 flex-1 resize-none bg-transparent py-1 text-[13.5px] leading-relaxed text-foreground outline-none placeholder:text-muted-foreground"
          />
          <Button
            size="sm"
            className="mb-0.5 h-8 shrink-0 px-3.5 text-[12.5px]"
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
