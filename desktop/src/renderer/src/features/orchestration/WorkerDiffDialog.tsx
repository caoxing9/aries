// Visual diff preview + selective per-file apply dialog for isolated git worktree
// workers, plus the Shared Collaboration Board item preview dialog.

import { AlertTriangle, Check, Copy, FileDiff, FileText, GitBranch, Layers, Loader2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { t, tf, useZh } from '@/i18n'
import { cn } from '@/lib/utils'
import { client, notify, useApp } from '@/store/app'
import { updateSettings, useSettings } from '@/store/settings'
import { Mark } from '../composer/marks'
import { Markdown } from '../timeline/Markdown'
import { type DiffFile, diffSetOf, oneSided, splitPath, totals } from '../review/diff'
import { DiffFiles } from '../review/DiffFiles'
import { Segmented, Spinner, Stat } from '../review/parts'
import {
  applyWorkerChanges,
  type BoardPreviewState,
  closeBoardItemPreview,
  closeWorkerDiffDialog,
  useOrchestration,
  type WorkerDiffDialogState,
} from './store'

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Always returns the explicit list of checked file paths to apply so truncated previews (>200 files) never silently apply hidden files. */
export function resolveWorkerDiffApplyPaths(
  files: readonly Pick<DiffFile, 'path'>[],
  selected: ReadonlySet<string>,
): string[] {
  return files.filter((f) => selected.has(f.path)).map((f) => f.path)
}

function WorkerDiffDialogBody({ state }: { state: WorkerDiffDialogState }) {
  useZh()
  const worker = useApp((s) => s.agents[state.worker.id]) ?? state.worker
  const layout = useSettings((s) => s.diffLayout)
  const [loading, setLoading] = useState(true)
  const [files, setFiles] = useState<DiffFile[]>([])
  const [fromDirty, setFromDirty] = useState(!!worker.lineage?.fromDirty)
  const [tooLarge, setTooLarge] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [applyError, setApplyError] = useState<string | null>(null)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [applying, setApplying] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const appliedPathKey = (worker.lineage?.appliedPaths ?? []).join('\0')
  const appliedPathSet = useMemo(() => new Set(appliedPathKey ? appliedPathKey.split('\0') : []), [appliedPathKey])

  useEffect(() => {
    let alive = true
    setLoading(true)
    setLoadError(null)
    client
      .request('agent.worker.diff.request', { workerId: worker.id }, 60_000)
      .then((payload) => {
        if (!alive) return
        const parsed = diffSetOf(payload)
        setFiles(parsed.files)
        setTooLarge(parsed.tooLarge)
        setFromDirty(payload.fromDirty === true || !!worker.lineage?.fromDirty)
        const already = new Set(appliedPathKey ? appliedPathKey.split('\0') : [])
        const unapplied = parsed.files.filter((f) => !already.has(f.path)).map((f) => f.path)
        setSelected(new Set(unapplied.length > 0 ? unapplied : parsed.files.map((f) => f.path)))
        if (parsed.error) setLoadError(parsed.error)
      })
      .catch((err) => {
        if (!alive) return
        setLoadError((err as Error).message)
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [worker.id, worker.lineage?.fromDirty, appliedPathKey])

  const selectedFiles = useMemo(() => files.filter((f) => selected.has(f.path)), [files, selected])
  const sum = useMemo(() => totals(selectedFiles), [selectedFiles])
  const single = files.length > 0 && files.every(oneSided)
  const allSelected = files.length > 0 && selected.size === files.length
  const alreadyApplied = !!worker.lineage?.appliedAt

  const toggleFile = (path: string) => {
    setApplyError(null)
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const toggleAll = () => {
    setApplyError(null)
    setSelected(allSelected ? new Set() : new Set(files.map((f) => f.path)))
  }

  const scrollToFile = (path: string) => {
    const container = scrollRef.current
    if (!container) return
    const target = Array.from(container.querySelectorAll<HTMLElement>('[data-file]')).find(
      (el) => el.dataset.file === path,
    )
    target?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  const applySelected = async () => {
    if (applying || selectedFiles.length === 0) return
    setApplying(true)
    setApplyError(null)
    const paths = resolveWorkerDiffApplyPaths(files, selected)
    const res = await applyWorkerChanges(worker, false, paths)
    setApplying(false)
    if (res.ok) {
      closeWorkerDiffDialog()
    } else if (res.error) {
      setApplyError(res.error)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && closeWorkerDiffDialog()}>
      <DialogContent
        className="flex h-[min(88vh,860px)] w-[min(94vw,1260px)] flex-col gap-0 overflow-hidden p-0 sm:max-w-none"
        data-testid="worker-diff-dialog"
      >
        <DialogHeader className="flex-row flex-wrap items-center gap-2.5 border-b px-5 py-3.5 pr-12">
          <FileDiff className="size-4 shrink-0 text-primary" />
          <Mark provider={worker.provider} size={16} />
          <DialogTitle className="max-w-[440px] truncate text-[15px] font-semibold">
            {worker.lineage?.label || worker.title}
          </DialogTitle>
          {worker.lineage?.worktreeBranch && (
            <span className="flex items-center gap-1 rounded-md bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
              <GitBranch className="size-3" />
              {worker.lineage.worktreeBranch}
            </span>
          )}
          {fromDirty && (
            <span className="rounded-md bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
              {t('Dirty snapshot baseline')}
            </span>
          )}
          <span className="flex-1" />
          {!loading && files.length > 0 && <Stat {...sum} />}
          {!loading && !single && files.length > 0 && (
            <Segmented
              value={layout}
              options={[
                ['unified', t('Unified')],
                ['split', t('Split')],
              ]}
              onChange={(diffLayout) => updateSettings({ diffLayout })}
            />
          )}
        </DialogHeader>

        {loading ? (
          <div className="flex flex-1 items-center justify-center">
            <Spinner />
          </div>
        ) : loadError ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-[13.5px] text-(--danger)">
            <AlertTriangle className="size-5" />
            <span>{loadError}</span>
          </div>
        ) : files.length === 0 ? (
          <div className="flex flex-1 items-center justify-center text-[13.5px] text-muted-foreground">
            {t('No changes')}
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 overflow-hidden">
            {/* File selection sidebar */}
            <aside className="scroll-thin flex w-72 shrink-0 flex-col border-r bg-muted/25">
              <label className="flex cursor-pointer items-center gap-2.5 border-b px-3.5 py-2.5 text-[12px] font-medium text-muted-foreground select-none hover:bg-accent/50">
                <input type="checkbox" checked={allSelected} onChange={toggleAll} className="size-4 accent-primary" />
                <span>
                  {selectedFiles.length} / {files.length} {t('files')}
                </span>
              </label>
              <div className="scroll-thin flex-1 overflow-y-auto py-1">
                {files.map((f) => {
                  const checked = selected.has(f.path)
                  const isApplied = appliedPathSet.has(f.path)
                  const { name, dir } = splitPath(f.path)
                  return (
                    <div
                      key={f.path}
                      className={cn(
                        'flex items-center gap-2 px-3 py-2 text-[12.5px] transition-colors hover:bg-accent/60',
                        !checked && 'opacity-55',
                      )}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleFile(f.path)}
                        aria-label={f.path}
                        className="size-4 shrink-0 accent-primary"
                      />
                      <button
                        type="button"
                        onClick={() => scrollToFile(f.path)}
                        title={f.path}
                        className="flex min-w-0 flex-1 flex-col text-left"
                      >
                        <span className="flex items-center gap-1.5">
                          <span className="truncate font-medium text-foreground">{name}</span>
                          {isApplied && (
                            <span className="shrink-0 rounded bg-(--ok)/12 px-1.5 py-0 text-[10px] font-medium text-(--ok)">
                              {t('Applied')}
                            </span>
                          )}
                        </span>
                        {dir && <span className="truncate text-[11px] text-muted-foreground">{dir}</span>}
                      </button>
                      <span className="flex shrink-0 gap-1 font-mono text-[11px] tabular-nums">
                        {f.additions > 0 && <span className="text-success">+{f.additions}</span>}
                        {f.deletions > 0 && <span className="text-destructive">−{f.deletions}</span>}
                      </span>
                    </div>
                  )
                })}
              </div>
              {tooLarge && (
                <div className="border-t px-3.5 py-2 text-[11.5px] text-muted-foreground">
                  {t('Diff truncated to first 200 files')}
                </div>
              )}
            </aside>

            {/* Diff viewer */}
            <div ref={scrollRef} className="scroll-thin min-h-0 flex-1 overflow-y-auto">
              <DiffFiles files={files} layout={single ? 'unified' : layout} wrap={false} className="text-[13px]" />
            </div>
          </div>
        )}

        {/* Footer with conflict error display and selective apply */}
        <div className="flex flex-col gap-2 border-t bg-card/80 px-5 py-3">
          {applyError && (
            <div className="flex items-start gap-2 rounded-lg border border-(--danger)/35 bg-(--danger)/8 px-3 py-2 text-[12.5px] text-(--danger)">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" />
              <span className="min-w-0 flex-1 break-words">{applyError}</span>
            </div>
          )}
          <div className="flex items-center justify-end gap-2.5">
            <Button variant="secondary" size="sm" className="h-8 px-3.5 text-[12.5px]" onClick={closeWorkerDiffDialog}>
              {t('Close')}
            </Button>
            {!alreadyApplied && files.length > 0 && (
              <Button
                size="sm"
                className="h-8 px-3.5 text-[12.5px]"
                disabled={applying || selectedFiles.length === 0}
                onClick={() => void applySelected()}
                data-testid="worker-diff-apply-btn"
              >
                {applying ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
                {!tooLarge && selectedFiles.length === files.length
                  ? t('Apply changes')
                  : tf(selectedFiles.length === 1 ? 'Apply {} file' : 'Apply {} files', selectedFiles.length)}
              </Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function WorkerDiffDialog() {
  const state = useOrchestration((s) => s.workerDiffDialog)
  if (!state) return null
  return <WorkerDiffDialogBody key={state.worker.id} state={state} />
}

function BoardItemPreviewBody({ state }: { state: BoardPreviewState }) {
  useZh()
  const { boardId, item } = state
  const [loading, setLoading] = useState(true)
  const [content, setContent] = useState('')
  const [absolutePath, setAbsolutePath] = useState('')
  const [truncated, setTruncated] = useState(false)
  const [isBinary, setIsBinary] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError(null)
    client
      .request('agent.board.read.request', { boardId, itemId: item.id }, 30_000)
      .then((payload) => {
        if (!alive) return
        setContent(typeof payload.content === 'string' ? payload.content : '')
        setAbsolutePath(typeof payload.absolutePath === 'string' ? payload.absolutePath : '')
        setTruncated(payload.truncated === true)
        setIsBinary(payload.isBinary === true)
      })
      .catch((err) => {
        if (!alive) return
        setError((err as Error).message)
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [boardId, item.id])

  const copyPath = () => {
    if (!absolutePath) return
    void navigator.clipboard.writeText(absolutePath)
    notify(t('Path copied'))
  }

  const copyText = () => {
    if (!content) return
    void navigator.clipboard.writeText(content)
    notify(t('Copied'))
  }

  const isMarkdown = item.kind === 'note' || item.kind === 'verdict' || item.path.endsWith('.md')

  return (
    <Dialog open onOpenChange={(open) => !open && closeBoardItemPreview()}>
      <DialogContent
        className="flex h-[min(84vh,780px)] w-[min(90vw,940px)] flex-col gap-0 overflow-hidden p-0 sm:max-w-none"
        data-testid="board-preview-dialog"
      >
        <DialogHeader className="flex-row flex-wrap items-center gap-2.5 border-b px-5 py-3.5 pr-12">
          <Layers className="size-4 shrink-0 text-primary" />
          <span className="rounded bg-primary/10 px-2 py-0.5 font-mono text-[11px] font-medium text-primary uppercase">
            {item.kind}
          </span>
          <DialogTitle className="min-w-0 flex-1 truncate text-[15px] font-semibold">{item.title}</DialogTitle>
          {item.provider && (
            <span className="flex shrink-0 items-center gap-1.5 rounded-md bg-muted px-2 py-0.5 text-[11.5px] text-muted-foreground">
              <Mark provider={item.provider} size={13} />
              <span>{item.model || item.provider}</span>
            </span>
          )}
          {item.sizeBytes !== undefined && (
            <span className="shrink-0 font-mono text-[11.5px] text-muted-foreground">
              {formatBytes(item.sizeBytes)}
            </span>
          )}
        </DialogHeader>

        {loading ? (
          <div className="flex flex-1 items-center justify-center">
            <Spinner />
          </div>
        ) : error ? (
          <div className="flex flex-1 items-center justify-center gap-2 px-6 text-[13.5px] text-(--danger)">
            <AlertTriangle className="size-4" />
            <span>{error}</span>
          </div>
        ) : isBinary ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-[13.5px] text-muted-foreground">
            <FileText className="size-6 opacity-60" />
            <span>{t('Binary file cannot be previewed inline')}</span>
          </div>
        ) : (
          <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-6 py-4">
            {content ? (
              isMarkdown ? (
                <Markdown text={content} className="text-[13.5px] leading-relaxed" />
              ) : (
                <pre className="selectable font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap break-words text-foreground">
                  {content}
                </pre>
              )
            ) : (
              <p className="text-[13px] text-muted-foreground">{t('Empty file')}</p>
            )}
            {truncated && (
              <p className="mt-4 rounded-md bg-muted px-3 py-2 text-[12px] text-muted-foreground">
                {t('Preview truncated — copy path to inspect the full file on disk')}
              </p>
            )}
          </div>
        )}

        <div className="flex items-center gap-2.5 border-t bg-card/80 px-5 py-3">
          {absolutePath && (
            <button
              type="button"
              onClick={copyPath}
              title={absolutePath}
              className="flex min-w-0 items-center gap-1.5 truncate text-[12px] text-muted-foreground hover:text-foreground"
            >
              <Copy className="size-3.5 shrink-0" />
              <span className="truncate font-mono">{absolutePath}</span>
            </button>
          )}
          <span className="flex-1" />
          {!isBinary && content && (
            <Button size="sm" variant="secondary" className="h-8 px-3 text-[12.5px]" onClick={copyText}>
              <Copy className="size-3.5" />
              {t('Copy')}
            </Button>
          )}
          <Button size="sm" variant="secondary" className="h-8 px-3 text-[12.5px]" onClick={closeBoardItemPreview}>
            {t('Close')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function BoardItemPreviewDialog() {
  const state = useOrchestration((s) => s.boardPreview)
  if (!state) return null
  return <BoardItemPreviewBody key={`${state.boardId}:${state.item.id}`} state={state} />
}
