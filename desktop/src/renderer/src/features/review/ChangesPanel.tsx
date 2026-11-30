// The Changes panel beside a conversation: the workspace's uncommitted
// changes, live, every file's diff in one scroll under its header; the
// review written on them (line comments and a note) goes to the agent as
// one message. Its other tab lists the branch's commits.

import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  FileDiff,
  GitCommitHorizontal,
  Loader2,
  Maximize2,
  MessageSquare,
  Minimize2,
  RefreshCw,
  X,
} from 'lucide-react'
import { type KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import type { Workspace } from '@/lib/model'
import { cn } from '@/lib/utils'
import { useSettings } from '@/store/settings'
import { useApp } from '@/store/app'
import { useLayout } from '@/store/layout'
import { CommitsView } from './CommitsView'
import { EmptyState, LayoutToggle, Spinner, Stat } from './parts'
import { type DiffFile, oneSided, splitPath, totals } from './diff'
import { DiffView } from './DiffView'
import { addComment, openDialog, reloadChanges, removeComment, reviewTarget, sendReview, setNote, useReview, watchChanges } from './store'
import { Textarea } from '@/components/ui/textarea'

/** A file with more diff lines than this starts folded. */
const FOLD_LINES = 400

function FileHeader({
  file,
  open,
  onToggle,
  comments,
}: {
  file: DiffFile
  open: boolean
  onToggle: () => void
  comments: number
}) {
  const { name, dir } = splitPath(file.path)
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      className={cn(
        'sticky top-0 z-10 flex h-9 w-full items-center gap-1.5 border-b bg-background/95 pr-3 pl-2 text-left backdrop-blur-sm outline-none',
        'hover:bg-accent/50 focus-visible:bg-accent/60',
      )}
    >
      {open ? <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" /> : <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />}
      <span className="min-w-0 shrink truncate text-[13px] font-medium" title={file.path}>
        {name}
      </span>
      {dir && <span className="min-w-0 flex-1 truncate text-[12px] text-muted-foreground/80">{dir}</span>}
      {!dir && <span className="flex-1" />}
      {file.isNew && <span className="shrink-0 rounded bg-success/12 px-1.5 py-px text-[10.5px] font-medium text-success">New</span>}
      {file.isDeleted && (
        <span className="shrink-0 rounded bg-destructive/10 px-1.5 py-px text-[10.5px] font-medium text-destructive">Deleted</span>
      )}
      {comments > 0 && (
        <span className="flex shrink-0 items-center gap-1 text-[11.5px] text-primary" title={`${comments} comment${comments > 1 ? 's' : ''}`}>
          <MessageSquare className="size-3" />
          {comments}
        </span>
      )}
      {file.status === 'binary' ? (
        <span className="shrink-0 text-[11.5px] text-muted-foreground">Binary</span>
      ) : (
        <Stat additions={file.additions} deletions={file.deletions} />
      )}
    </button>
  )
}

function FileSection({ cwd, file, open, onToggle }: { cwd: string; file: DiffFile; open: boolean; onToggle: () => void }) {
  const layout = useSettings((s) => s.diffLayout)
  const all = useReview((s) => s.comments[cwd])
  const comments = useMemo(() => (all ?? []).filter((c) => c.path === file.path), [all, file.path])
  return (
    <section data-file={file.path} className="border-b last:border-b-0">
      <FileHeader file={file} open={open} onToggle={onToggle} comments={comments.length} />
      {open && (
        <DiffView
          file={file}
          layout={layout === 'split' && !oneSided(file) ? 'split' : 'unified'}
          comments={comments}
          onComment={(r, text) => addComment(cwd, { path: file.path, side: r.side, start: r.start, end: r.end, text })}
          onRemoveComment={(id) => removeComment(cwd, id)}
        />
      )}
    </section>
  )
}

/** The note sent with the comments: Enter sends, Shift+Enter breaks the line. */
function ReviewBox({ workspace }: { workspace: Workspace }) {
  const cwd = workspace.directory
  const note = useReview((s) => s.notes[cwd] ?? '')
  const count = useReview((s) => s.comments[cwd]?.length ?? 0)
  const target = useApp(() => reviewTarget(workspace))
  const title = useApp((s) => (target ? s.agents[target]?.title : undefined))
  const [sending, setSending] = useState(false)
  const ref = useRef<HTMLTextAreaElement>(null)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = '0px'
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`
  }, [note])

  const empty = !note.trim() && count === 0
  const send = async () => {
    if (empty || sending) return
    setSending(true)
    await sendReview(workspace)
    setSending(false)
  }
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      e.preventDefault()
      void send()
    }
  }
  const placeholder =
    count === 0
      ? 'Ask the agent about these changes, or + on a line to comment…'
      : count === 1
        ? 'Send 1 line comment, with a note…'
        : `Send ${count} line comments, with a note…`
  return (
    <div className="shrink-0 border-t bg-background px-3 pt-2 pb-3">
      <div className="flex min-h-5 items-center gap-1.5 px-1 pb-1.5 text-[11.5px] text-muted-foreground">
        {count > 0 ? (
          <>
            <span className="flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 font-medium text-primary">
              <MessageSquare className="size-3" />
              {count} comment{count > 1 ? 's' : ''}
            </span>
            <button
              type="button"
              className="flex items-center gap-0.5 rounded px-1 hover:text-foreground"
              onClick={() => useReview.setState((s) => ({ comments: { ...s.comments, [cwd]: [] } }))}
            >
              <X className="size-3" />
              Clear
            </button>
          </>
        ) : (
          <span>Review</span>
        )}
        <span className="ml-auto truncate">{title ? `To “${title}”` : 'No conversation to send to'}</span>
      </div>
      <div className="flex items-end gap-2 rounded-xl border bg-card py-1.5 pr-1.5 pl-3 shadow-xs focus-within:border-ring/40 focus-within:ring-3 focus-within:ring-ring/10">
        <Textarea
          ref={ref}
          rows={1}
          value={note}
          onChange={(e) => setNote(cwd, e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
          aria-label="Review note"
          className="selectable max-h-40 min-h-[30px] flex-1 resize-none bg-transparent py-[5px] text-[13px] leading-[1.5] outline-none placeholder:text-muted-foreground/75"
        />
        <Button
          size="icon"
          variant={empty ? 'secondary' : 'default'}
          className="size-7 rounded-full"
          disabled={empty || sending || !target}
          title="Send review (Enter)"
          aria-label="Send review"
          onClick={() => void send()}
        >
          {sending ? <Loader2 className="size-3.5 animate-spin" /> : <ArrowUp className="size-4" />}
        </Button>
      </div>
    </div>
  )
}

function ChangesView({ workspace }: { workspace: Workspace }) {
  const cwd = workspace.directory
  const changes = useReview((s) => s.changes[cwd])
  const busy = useReview((s) => s.busy[cwd])
  const [folded, setFolded] = useState<Record<string, boolean>>({})

  useEffect(() => watchChanges(cwd), [cwd])

  const files = changes?.files ?? []
  const sum = totals(files)
  const isFolded = (f: DiffFile) => folded[f.path] ?? f.hunks.reduce((n, h) => n + h.lines.length, 0) > FOLD_LINES
  const allFolded = files.length > 0 && files.every(isFolded)

  if (!changes?.loaded) {
    return (
      <div className="flex flex-1 items-center justify-center pb-12">
        <Spinner />
      </div>
    )
  }
  if (changes.error && !files.length) {
    return (
      <EmptyState icon={<FileDiff />} title="Could not read the changes" detail={changes.error}>
        <Button size="sm" variant="outline" className="mt-2" onClick={() => reloadChanges(cwd)}>
          <RefreshCw />
          Try again
        </Button>
      </EmptyState>
    )
  }
  if (!files.length) {
    return changes.tooLarge ? (
      <EmptyState icon={<FileDiff />} title="Too many changes to show" detail="Commit some of them, or look in a terminal." />
    ) : (
      <EmptyState icon={<Check />} title="No changes" detail="What the agents change shows here." />
    )
  }
  return (
    <>
      <div className="flex h-9 shrink-0 items-center gap-2 border-b pr-2 pl-3">
        <span className="text-[12.5px] text-muted-foreground">
          {files.length} file{files.length > 1 ? 's' : ''}
          {changes.tooLarge && ' (more not shown)'}
        </span>
        <Stat {...sum} />
        <span className="flex-1" />
        <Button variant="ghost"
          size="icon-xs"
          className="text-muted-foreground"
          title={allFolded ? 'Expand all' : 'Collapse all'}
          onClick={() => setFolded(Object.fromEntries(files.map((f) => [f.path, !allFolded])))}
        >
          {allFolded ? <ChevronsUpDown className="size-3.5" /> : <ChevronsDownUp className="size-3.5" />}
        </Button>
        <Button size="sm" variant="outline" disabled={!!busy} onClick={() => openDialog({ kind: 'commit', cwd })}>
          {busy === 'Commit' ? <Loader2 className="animate-spin" /> : <GitCommitHorizontal />}
          Commit
        </Button>
      </div>
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
        {files.map((f) => (
          <FileSection key={f.path} cwd={cwd} file={f} open={!isFolded(f)} onToggle={() => setFolded((s) => ({ ...s, [f.path]: !isFolded(f) }))} />
        ))}
      </div>
      <ReviewBox workspace={workspace} />
    </>
  )
}

type Tab = 'changes' | 'commits'

/** The width the panel had before it was widened, to go back to. */
let narrow: number | null = null

/** Widens the panel for a diff side by side, and back. */
function WidenButton() {
  const width = useLayout((l) => l.rightWidth)
  const wide = narrow !== null && width > narrow
  return (
    <Button variant="ghost"
      size="icon-xs"
      className="text-muted-foreground"
      title={wide ? 'Narrow the panel' : 'Widen the panel'}
      onClick={() => {
        if (wide && narrow !== null) {
          useLayout.setState({ rightWidth: narrow })
          narrow = null
        } else {
          narrow = width
          useLayout.setState({ rightWidth: Math.max(width, Math.min(1100, window.innerWidth - 560)) })
        }
      }}
    >
      {wide ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
    </Button>
  )
}

export function ChangesPanel({ workspace }: { workspace: Workspace }) {
  const [tab, setTab] = useState<Tab>('changes')
  const count = useReview((s) => s.changes[workspace.directory]?.files.length)
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b px-2.5">
        <div role="tablist" className="flex items-center gap-0.5">
          {(['changes', 'commits'] as const).map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
              className={cn(
                'flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[13px] text-muted-foreground outline-none',
                'hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40',
                tab === id && 'bg-accent font-medium text-foreground',
              )}
            >
              {id === 'changes' ? 'Changes' : 'Commits'}
              {id === 'changes' && !!count && (
                <span className="rounded-full bg-background/80 px-1.5 text-[11px] text-muted-foreground tabular-nums">{count}</span>
              )}
            </button>
          ))}
        </div>
        <span className="flex-1" />
        <LayoutToggle />
        <WidenButton />
      </div>
      {tab === 'changes' ? <ChangesView key={workspace.directory} workspace={workspace} /> : <CommitsView workspace={workspace} />}
    </div>
  )
}

/** The panel button's badge: the workspace's `+adds −dels`, when there are any. */
export function ChangesBadge({ workspace }: { workspace: Workspace }) {
  // While the panel shows them, the live changes; else the workspace's record.
  const live = useReview((s) => (s.watching === workspace.directory ? s.changes[workspace.directory] : undefined))
  const sum = live?.loaded && !live.error ? totals(live.files) : { additions: workspace.additions, deletions: workspace.deletions }
  if (!sum.additions && !sum.deletions) return null
  return <Stat {...sum} className="text-[11px]" />
}
