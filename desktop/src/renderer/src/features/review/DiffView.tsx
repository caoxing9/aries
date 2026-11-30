// One file's diff, in one column or old beside new, with syntax colours.
// Given `onComment`, a + beside a line (dragged over more lines, or a
// selection of lines) opens a comment under them; the comments made show
// where they were left.

import { FileWarning, MessageSquare, Plus, Trash2 } from 'lucide-react'
import { Fragment, type KeyboardEvent, type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import {
  type DiffFile,
  type HunkHeader,
  type LineComment,
  type LineKind,
  rangeLabel,
  type Side,
  type SplitCell,
  type SplitRow,
  splitRows,
  type UnifiedRow,
  unifiedRows,
} from './diff'
import { type Token, useTokens } from './highlight'
import { Textarea } from '@/components/ui/textarea'

export interface LineRange {
  side: Side
  start: number
  end: number
}

interface Anchor {
  side: Side
  line: number
}

const inRange = (r: LineRange | null, a: Anchor | undefined) =>
  !!r && !!a && r.side === a.side && a.line >= r.start && a.line <= r.end

const rowTone: Record<LineKind, string> = {
  add: 'bg-[color-mix(in_oklab,var(--success)_11%,transparent)]',
  remove: 'bg-[color-mix(in_oklab,var(--destructive)_10%,transparent)]',
  context: '',
}
const gutterTone: Record<LineKind, string> = {
  add: 'bg-[color-mix(in_oklab,var(--success)_17%,transparent)] text-success/80',
  remove: 'bg-[color-mix(in_oklab,var(--destructive)_15%,transparent)] text-destructive/80',
  context: 'text-muted-foreground/55',
}
const sign: Record<LineKind, string> = { add: '+', remove: '−', context: '' }

function Code({ content, tokens }: { content: string; tokens?: Token[] }) {
  if (!content) return <>{'​'}</>
  if (!tokens) return <>{content}</>
  return (
    <>
      {tokens.map((t, i) => (
        <span key={i} style={t.style}>
          {t.content}
        </span>
      ))}
    </>
  )
}

/** A file's diff could not be shown as lines: why, centered in its place. */
export function DiffNotice({ icon, children }: { icon?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-center justify-center gap-2 px-4 py-6 text-[12.5px] text-muted-foreground">
      {icon ?? <FileWarning className="size-4 opacity-70" />}
      {children}
    </div>
  )
}

function CommentCard({ comment, onRemove }: { comment: LineComment; onRemove?: () => void }) {
  return (
    <div className="group/comment mx-3 my-2 flex max-w-[640px] items-start gap-2.5 rounded-lg border bg-card px-3 py-2.5 font-sans shadow-xs">
      <span className="mt-px flex size-[22px] shrink-0 items-center justify-center rounded-full bg-primary/12 text-primary">
        <MessageSquare className="size-3" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-[11px] font-semibold text-muted-foreground">
          {rangeLabel(comment)}
          {comment.side === 'old' && ' (old)'}
        </div>
        <div className="selectable text-[13px] leading-[1.5] break-words whitespace-pre-wrap">{comment.text}</div>
      </div>
      {onRemove && (
        <Button variant="ghost"
          size="icon-xs"
          className="text-muted-foreground opacity-0 group-hover/comment:opacity-100 focus-visible:opacity-100"
          title="Delete comment"
          onClick={onRemove}
        >
          <Trash2 className="size-3.5" />
        </Button>
      )}
    </div>
  )
}

function CommentDraft({ range, onSave, onCancel }: { range: LineRange; onSave: (text: string) => void; onCancel: () => void }) {
  const [text, setText] = useState('')
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    ref.current?.focus()
  }, [])
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = '0px'
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 56), 200)}px`
  }, [text])
  const save = () => text.trim() && onSave(text.trim())
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onCancel()
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      save()
    }
  }
  return (
    <div className="mx-3 my-2 flex max-w-[640px] flex-col gap-2 rounded-lg border border-primary/35 bg-card p-2.5 font-sans shadow-sm ring-3 ring-primary/8">
      <div className="px-0.5 text-[11px] font-semibold text-muted-foreground">
        {rangeLabel(range)}
        {range.side === 'old' && ' (old)'}
      </div>
      <Textarea
        ref={ref}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder="Leave a comment for the agent"
        className="selectable w-full resize-none rounded-md border bg-background px-2.5 py-2 text-[13px] leading-[1.5] outline-none placeholder:text-muted-foreground/70 focus:ring-2 focus:ring-ring/30"
      />
      <div className="flex items-center justify-end gap-1.5">
        <span className="mr-auto pl-0.5 text-[11px] text-muted-foreground/80">Enter to add · Esc to cancel</span>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button variant="ghost" size="sm" disabled={!text.trim()} onClick={save}>
          Comment
        </Button>
      </div>
    </div>
  )
}

/** The + beside a line: pressed, a comment on it; dragged, on the lines it passes. */
function AddButton({ onStart, className }: { onStart: () => void; className?: string }) {
  return (
    <button
      type="button"
      title="Comment on this line (drag for more)"
      aria-label="Comment on this line"
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.preventDefault()
        onStart()
      }}
      className={cn(
        'absolute top-1/2 z-10 flex size-[18px] -translate-y-1/2 items-center justify-center rounded-[5px] bg-primary text-primary-foreground shadow-sm',
        'opacity-0 transition-opacity group-hover/row:opacity-100 hover:scale-110 focus-visible:opacity-100',
        className,
      )}
    >
      <Plus className="size-3" strokeWidth={2.5} />
    </button>
  )
}

export function DiffView({
  file,
  layout,
  comments = [],
  onComment,
  onRemoveComment,
}: {
  file: DiffFile
  layout: 'unified' | 'split'
  comments?: LineComment[]
  onComment?: (range: LineRange, text: string) => void
  onRemoveComment?: (id: string) => void
}) {
  const tokens = useTokens(file)
  const [draft, setDraft] = useState<LineRange | null>(null)
  const [drag, setDrag] = useState<{ side: Side; from: number; to: number } | null>(null)
  const [pill, setPill] = useState<(LineRange & { x: number; y: number }) | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const commentable = !!onComment

  // A drag over the gutter ends where the pointer is let go.
  useEffect(() => {
    if (!drag) return
    const up = () => {
      setDraft({ side: drag.side, start: Math.min(drag.from, drag.to), end: Math.max(drag.from, drag.to) })
      setDrag(null)
    }
    window.addEventListener('pointerup', up)
    return () => window.removeEventListener('pointerup', up)
  }, [drag])

  // The "Comment" button goes with the selection it was for.
  useEffect(() => {
    if (!pill) return
    const onChange = () => {
      if (window.getSelection()?.isCollapsed) setPill(null)
    }
    document.addEventListener('selectionchange', onChange)
    return () => document.removeEventListener('selectionchange', onChange)
  }, [pill])

  const dragRange: LineRange | null = drag
    ? { side: drag.side, start: Math.min(drag.from, drag.to), end: Math.max(drag.from, drag.to) }
    : null
  const marked = dragRange ?? draft

  const start = (a: Anchor) => {
    setPill(null)
    setDrag({ side: a.side, from: a.line, to: a.line })
  }
  const enter = (a: Anchor | undefined) => {
    if (drag && a && a.side === drag.side) setDrag({ ...drag, to: a.line })
  }

  // Text selected over lines: a "Comment" button where it ends.
  const onMouseUp = () => {
    if (!commentable || drag) return
    const sel = window.getSelection()
    const el = box.current
    if (!sel || sel.isCollapsed || !el || !el.contains(sel.anchorNode)) {
      setPill(null)
      return
    }
    const anchors = [...el.querySelectorAll<HTMLElement>('[data-anchor]')]
      .filter((n) => sel.containsNode(n, true))
      .map((n) => {
        const [side, line] = (n.dataset.anchor ?? '').split(':')
        return { side: side as Side, line: Number(line) }
      })
    const side: Side = anchors.some((a) => a.side === 'new') ? 'new' : 'old'
    const lines = anchors.filter((a) => a.side === side).map((a) => a.line)
    if (!lines.length) return setPill(null)
    const rect = sel.getRangeAt(0).getBoundingClientRect()
    const outer = el.getBoundingClientRect()
    setPill({
      side,
      start: Math.min(...lines),
      end: Math.max(...lines),
      x: Math.min(rect.right - outer.left, outer.width - 96),
      y: rect.bottom - outer.top + 4,
    })
  }

  const unified = useMemo(() => (layout === 'unified' ? unifiedRows(file) : []), [file, layout])
  const split = useMemo(() => (layout === 'split' ? splitRows(file) : []), [file, layout])

  // Comments under the line they end on; one whose line is gone, at the end.
  const placed = new Set<string>()
  const commentsAt = (anchors: (Anchor | undefined)[]): ReactNode => {
    const here = comments.filter((c) => anchors.some((a) => a && a.side === c.side && a.line === c.end))
    const isDraft = draft && anchors.some((a) => a && a.side === draft.side && a.line === draft.end)
    if (!here.length && !isDraft) return null
    for (const c of here) placed.add(c.id)
    return (
      <div className="border-y border-border/60 bg-muted/35 py-0.5">
        {here.map((c) => (
          <CommentCard key={c.id} comment={c} onRemove={onRemoveComment && (() => onRemoveComment(c.id))} />
        ))}
        {isDraft && draft && (
          <CommentDraft
            range={draft}
            onCancel={() => setDraft(null)}
            onSave={(text) => {
              onComment?.(draft, text)
              setDraft(null)
            }}
          />
        )}
      </div>
    )
  }

  if (file.status === 'binary') return <DiffNotice>Binary file not shown</DiffNotice>
  if (file.status === 'too_large') {
    return (
      <DiffNotice>
        This diff is too large to show here
        {file.additions + file.deletions > 0 && (
          <span className="font-mono text-[11.5px]">
            (<span className="text-success">+{file.additions}</span> <span className="text-destructive">−{file.deletions}</span>)
          </span>
        )}
      </DiffNotice>
    )
  }
  if (!file.hunks.length) {
    return <DiffNotice>{file.isNew ? 'Empty file' : 'No changes to its lines'}</DiffNotice>
  }

  const maxLine = file.hunks.reduce((m, h) => Math.max(m, h.oldStart + h.oldCount, h.newStart + h.newCount), 0)
  const numW = `${Math.max(2, String(maxLine).length) + 1.6}ch`
  const tok = (hunk: number, index: number): Token[] | undefined => tokens?.get(`${hunk}:${index}`)

  // A whole file added or removed: its one hunk says nothing.
  const wholeFile = (file.isNew || file.isDeleted) && file.hunks.length === 1
  const hunkRow = (h: HunkHeader) =>
    wholeFile ? null : (
    <div
      key={`h${h.hunk}`}
      className="flex h-7 items-center border-y border-border/50 bg-muted/45 px-3 text-[11px] text-muted-foreground/80 first:border-t-0"
    >
      <span className="truncate">{h.label}</span>
      {h.hidden > 0 && <span className="ml-auto shrink-0 pl-3 font-sans">{h.hidden} unchanged lines</span>}
    </div>
  )

  const renderUnified = (r: UnifiedRow, i: number) => {
    const anchor: Anchor | undefined =
      r.kind === 'remove' ? (r.oldLine ? { side: 'old', line: r.oldLine } : undefined) : r.newLine ? { side: 'new', line: r.newLine } : undefined
    const on = inRange(marked, anchor)
    return (
      // Keyed by the line, so a comment being written stays as the changes update.
      <Fragment key={anchor ? `u:${anchor.side}:${anchor.line}` : i}>
        <div
          data-anchor={anchor ? `${anchor.side}:${anchor.line}` : undefined}
          onPointerEnter={() => enter(anchor)}
          className={cn('group/row relative grid', rowTone[r.kind], on && 'bg-primary/12')}
          style={{ gridTemplateColumns: `${numW} ${numW} 1.25rem minmax(0,1fr)` }}
        >
          <span className={cn('pr-2 text-right select-none tabular-nums', gutterTone[r.kind], on && 'bg-primary/18')}>{r.oldLine ?? ''}</span>
          <span className={cn('pr-2 text-right select-none tabular-nums', gutterTone[r.kind], on && 'bg-primary/18')}>{r.newLine ?? ''}</span>
          <span className={cn('text-center select-none', r.kind === 'add' ? 'text-success' : 'text-destructive')}>{sign[r.kind]}</span>
          <span className="shiki selectable pr-3 break-words whitespace-pre-wrap [overflow-wrap:anywhere]">
            <Code content={r.content} tokens={tok(r.hunk, r.index)} />
          </span>
          {commentable && anchor && (
            <AddButton onStart={() => start(anchor)} className="left-[calc(var(--w)*2-9px)]" />
          )}
        </div>
        {commentable && commentsAt([anchor])}
      </Fragment>
    )
  }

  const cellAnchor = (cell: SplitCell | undefined, pair: SplitRow, left: boolean): Anchor | undefined => {
    if (!cell) return undefined
    // A context line is commented on as the new file has it.
    if (cell.kind === 'context') return left ? (pair.new ? { side: 'new', line: pair.new.line } : undefined) : { side: 'new', line: cell.line }
    return { side: cell.kind === 'remove' ? 'old' : 'new', line: cell.line }
  }

  const renderCell = (cell: SplitCell | undefined, anchor: Anchor | undefined, left: boolean) => {
    const on = inRange(marked, anchor)
    if (!cell) return <div className={cn('bg-muted/40', left && 'border-r border-border/60')} />
    return (
      <div
        data-anchor={anchor ? `${anchor.side}:${anchor.line}` : undefined}
        onPointerEnter={() => enter(anchor)}
        className={cn('group/row relative grid min-w-0', rowTone[cell.kind], on && 'bg-primary/12', left && 'border-r border-border/60')}
        style={{ gridTemplateColumns: `${numW} 1.25rem minmax(0,1fr)` }}
      >
        <span className={cn('pr-2 text-right select-none tabular-nums', gutterTone[cell.kind], on && 'bg-primary/18')}>{cell.line}</span>
        <span className={cn('text-center select-none', cell.kind === 'add' ? 'text-success' : 'text-destructive')}>{sign[cell.kind]}</span>
        <span className="shiki selectable pr-3 break-words whitespace-pre-wrap [overflow-wrap:anywhere]">
          <Code content={cell.content} tokens={tok(cell.hunk, cell.index)} />
        </span>
        {commentable && anchor && <AddButton onStart={() => start(anchor)} className="left-[calc(var(--w)-9px)]" />}
      </div>
    )
  }

  const renderPair = (r: SplitRow) => {
    const a = cellAnchor(r.old, r, true)
    const b = cellAnchor(r.new, r, false)
    return (
      <Fragment key={`p:${a?.side}:${a?.line}:${b?.side}:${b?.line}`}>
        <div className="grid grid-cols-2">
          {renderCell(r.old, a, true)}
          {renderCell(r.new, b, false)}
        </div>
        {commentable && commentsAt([a, b])}
      </Fragment>
    )
  }

  const body =
    layout === 'unified'
      ? unified.map((r, i) => (r.type === 'hunk' ? hunkRow(r) : renderUnified(r, i)))
      : split.map((r) => (r.type === 'hunk' ? hunkRow(r) : renderPair(r)))
  const strays = comments.filter((c) => !placed.has(c.id))

  return (
    <div
      ref={box}
      onMouseUp={onMouseUp}
      className={cn('relative font-mono text-[12px] leading-5', drag && 'cursor-ns-resize select-none')}
      style={{ ['--w' as string]: numW }}
    >
      {body}
      {strays.length > 0 && (
        <div className="border-t bg-muted/35 py-0.5">
          <div className="px-3 pt-2 font-sans text-[11px] text-muted-foreground">On lines no longer in the diff</div>
          {strays.map((c) => (
            <CommentCard key={c.id} comment={c} onRemove={onRemoveComment && (() => onRemoveComment(c.id))} />
          ))}
        </div>
      )}
      {pill && (
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            setDraft({ side: pill.side, start: pill.start, end: pill.end })
            setPill(null)
            window.getSelection()?.removeAllRanges()
          }}
          className="absolute z-20 flex h-7 items-center gap-1.5 rounded-full border bg-popover px-2.5 font-sans text-[12px] font-medium shadow-md hover:bg-accent"
          style={{ left: Math.max(8, pill.x - 40), top: pill.y }}
        >
          <MessageSquare className="size-3.5 text-primary" />
          Comment
        </button>
      )}
    </div>
  )
}
