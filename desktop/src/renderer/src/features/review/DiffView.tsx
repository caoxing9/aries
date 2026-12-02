// One file's diff, in one column or old beside new, with syntax colours.
// Given `onComment`, a + beside a line (dragged over more lines, or a
// selection of lines) opens a comment under them; the comments made show
// where they were left.

import { FileWarning, Pencil, Plus, TextQuote, Trash2 } from 'lucide-react'
import { Fragment, type KeyboardEvent, type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { t, tf } from '@/i18n'
import { cn } from '@/lib/utils'
import {
  type DiffFile,
  type HunkHeader,
  type LineComment,
  type LineKind,
  type Side,
  type Span,
  type SplitCell,
  type SplitRow,
  splitRows,
  type UnifiedRow,
  unifiedRows,
  wordMarks,
} from './diff'
import { type Token, useTokens } from './highlight'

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

// The changed lines on
// a wash of their colour, a bar of it between the numbers and the code,
// the words that changed a shade deeper; no + or − signs.
const rowTone: Record<LineKind, string> = {
  add: 'bg-[color-mix(in_oklab,var(--success)_12%,var(--background))]',
  remove: 'bg-[color-mix(in_oklab,var(--destructive)_11%,var(--background))]',
  context: '',
}
const barTone: Record<LineKind, string> = {
  add: 'bg-success',
  remove: 'bg-destructive',
  context: '',
}
const wordTone: Record<LineKind, string> = {
  add: 'bg-[color-mix(in_oklab,var(--success)_28%,transparent)]',
  remove: 'bg-[color-mix(in_oklab,var(--destructive)_26%,transparent)]',
  context: '',
}

/**
 * What a quote of a selection takes: its words; over removed lines and added
 * ones at once, those whole lines as a diff (`-` and `+` before them), so
 * which is the old text and which the new stays plain.
 */
function selectedWords(rows: HTMLElement[], words: string): string {
  const kinds = new Set(rows.map((r) => r.dataset.kind))
  if (!kinds.has('add') || !kinds.has('remove')) return words
  const sign: Record<string, string> = { add: '+', remove: '-', context: ' ' }
  const lines = rows.map(
    (r) => `${sign[r.dataset.kind ?? 'context'] ?? ' '}${r.querySelector('[data-code]')?.textContent ?? ''}`,
  )
  const body = lines.join('\n')
  const ticks = Math.max(3, ...[...body.matchAll(/`+/g)].map((m) => m[0].length + 1))
  const fence = '`'.repeat(ticks)
  return `${fence}diff\n${body}\n${fence}`
}

const PILL =
  'flex h-7 items-center gap-1.5 rounded-full border bg-popover px-2.5 text-[12px] font-medium shadow-md hover:bg-accent'

/** "Line 4", "Lines 9–11". */
export function linesLabel(r: { start: number; end: number }): string {
  return r.start === r.end ? tf('Line {}', r.start) : tf('Lines {}–{}', r.start, r.end)
}

/** A line's text in its colours, the changed words marked. */
function Code({ content, tokens, marks, kind }: { content: string; tokens?: Token[]; marks?: Span[]; kind: LineKind }) {
  if (!content) return <>{'\u200b'}</>
  const pieces: Token[] = tokens ?? [{ content }]
  if (!marks?.length) {
    return (
      <>
        {pieces.map((tok, i) => (
          <span key={i} style={tok.style}>
            {tok.content}
          </span>
        ))}
      </>
    )
  }
  // The tokens cut where a marked span starts or ends.
  const out: ReactNode[] = []
  let at = 0
  let key = 0
  for (const tok of pieces) {
    let from = 0
    while (from < tok.content.length) {
      const pos = at + from
      const inside = marks.find(([f, e]) => pos >= f && pos < e)
      const next = inside ? inside[1] : Math.min(...marks.map(([f]) => (f > pos ? f : Number.POSITIVE_INFINITY)))
      const to = Math.min(tok.content.length, next - at)
      const text = tok.content.slice(from, to)
      // A <mark>, not a span: the code's spans have no background of their own.
      out.push(
        inside ? (
          <mark
            key={key++}
            style={tok.style}
            className={cn('rounded-[2px] text-inherit dark:[color:var(--shiki-dark,inherit)]', wordTone[kind])}
          >
            {text}
          </mark>
        ) : (
          <span key={key++} style={tok.style}>
            {text}
          </span>
        ),
      )
      from = to
    }
    at += tok.content.length
  }
  return <>{out}</>
}

/** A file's diff could not be shown as lines: why, centered in its place. */
export function DiffNotice({ icon, children }: { icon?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-center justify-center gap-2 px-4 py-6 font-sans text-[12.5px] text-muted-foreground">
      {icon ?? <FileWarning className="size-4 opacity-70" />}
      {children}
    </div>
  )
}

/** A comment kept for the review, under its lines. */
function CommentCard({ comment, onRemove }: { comment: LineComment; onRemove?: () => void }) {
  return (
    <div className="mx-3 my-2 flex max-w-[640px] items-start gap-2 rounded-lg border border-foreground/10 bg-popover/95 p-3">
      <span className="flex size-[22px] shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary">
        <Pencil className="size-[11px]" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="text-[11px] font-semibold text-muted-foreground">
          {linesLabel(comment)}
          {comment.side === 'old' && ` ${t('(old)')}`}
        </div>
        <div className="selectable text-[12px] break-words whitespace-pre-wrap text-foreground">{comment.text}</div>
      </div>
      {onRemove && (
        <Button
          variant="ghost"
          size="icon-sm"
          className="-my-[3px] -mr-1.5 text-muted-foreground"
          title={t('Delete comment')}
          aria-label={t('Delete comment')}
          onClick={onRemove}
        >
          <Trash2 className="size-4" />
        </Button>
      )}
    </div>
  )
}

/** A comment being written under its lines. */
function CommentDraft({
  range,
  onSave,
  onCancel,
}: {
  range: LineRange
  onSave: (text: string) => void
  onCancel: () => void
}) {
  const [text, setText] = useState('')
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    ref.current?.focus()
  }, [])
  const save = () => text.trim() && onSave(text.trim())
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onCancel()
    } else if (e.key === 'Enter') {
      e.preventDefault()
      save()
    }
  }
  return (
    <div className="mx-3 my-2 flex max-w-[640px] flex-col gap-2 rounded-lg border border-foreground/10 bg-popover/95 p-3">
      <div className="text-[11px] font-semibold text-muted-foreground">
        {linesLabel(range)}
        {range.side === 'old' && ` ${t('(old)')}`}
      </div>
      <input
        ref={ref}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder={t('Leave a comment for the agent')}
        className="selectable h-8 w-full rounded-md border border-input bg-background px-3 text-[14px] outline-none placeholder:text-muted-foreground/70 focus:border-ring focus:ring-3 focus:ring-ring/25"
      />
      <div className="flex items-center justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onCancel}>
          {t('Cancel')}
        </Button>
        <Button size="sm" className={cn(!text.trim() && 'opacity-50')} onClick={save}>
          {t('Comment')}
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
      title={t('Comment on these lines')}
      aria-label={t('Comment on these lines')}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.preventDefault()
        onStart()
      }}
      className={cn(
        'absolute top-0.5 z-10 flex size-[18px] items-center justify-center rounded-[5px] bg-primary text-primary-foreground',
        'opacity-0 transition-opacity group-hover/row:opacity-100 hover:opacity-80 focus-visible:opacity-100',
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
  onQuote,
  wrap = true,
}: {
  file: DiffFile
  layout: 'unified' | 'split'
  comments?: LineComment[]
  onComment?: (range: LineRange, text: string) => void
  /** Words selected over lines, quoted in the conversation's composer. */
  onQuote?: (range: LineRange, words: string) => void
  onRemoveComment?: (id: string) => void
  /** Long lines wrap (the explorer's page) or run on (a tab, its split clipping each side). */
  wrap?: boolean
}) {
  const tokens = useTokens(file)
  const marks = useMemo(() => wordMarks(file), [file])
  const [draft, setDraft] = useState<LineRange | null>(null)
  const [drag, setDrag] = useState<{ side: Side; from: number; to: number } | null>(null)
  const [pill, setPill] = useState<(LineRange & { x: number; y: number; words: string }) | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const commentable = !!onComment
  const selectable = commentable || !!onQuote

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

  // Text selected over lines: "Quote" and "Comment" buttons where it ends.
  const onMouseUp = () => {
    if (!selectable || drag) return
    const sel = window.getSelection()
    const el = box.current
    if (!sel || sel.isCollapsed || !el || !el.contains(sel.anchorNode)) {
      setPill(null)
      return
    }
    const rows = [...el.querySelectorAll<HTMLElement>('[data-anchor]')].filter((n) => sel.containsNode(n, true))
    const anchors = rows.map((n) => {
      const [side, line] = (n.dataset.anchor ?? '').split(':')
      return { side: side as Side, line: Number(line) }
    })
    const side: Side = anchors.some((a) => a.side === 'new') ? 'new' : 'old'
    const lines = anchors.filter((a) => a.side === side).map((a) => a.line)
    if (!lines.length) return setPill(null)
    const words = selectedWords(rows, sel.toString().replace(/\n+$/, ''))
    if (!words.trim()) return setPill(null)
    const rect = sel.getRangeAt(0).getBoundingClientRect()
    const outer = el.getBoundingClientRect()
    const width = (onQuote ? 80 : 0) + (commentable ? 100 : 0)
    setPill({
      side,
      words,
      start: Math.min(...lines),
      end: Math.max(...lines),
      x: Math.min(rect.right - outer.left, outer.width - width + 40),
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
      <div className="py-0.5">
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

  if (file.status === 'binary') return <DiffNotice>{t('Binary file not shown')}</DiffNotice>
  if (file.status === 'too_large') {
    return (
      <DiffNotice>
        {t('This diff is too large to show here')}
        {file.additions + file.deletions > 0 && (
          <span className="font-mono text-[11.5px]">
            (<span className="text-success">+{file.additions}</span>{' '}
            <span className="text-destructive">−{file.deletions}</span>)
          </span>
        )}
      </DiffNotice>
    )
  }
  if (!file.hunks.length) {
    return <DiffNotice>{file.isNew ? t('Empty file') : t('No changes to its lines')}</DiffNotice>
  }

  const maxLine = file.hunks.reduce((m, h) => Math.max(m, h.oldStart + h.oldCount, h.newStart + h.newCount), 0)
  const numW = `${Math.max(2, String(maxLine).length) + 1.2}ch`
  const tok = (hunk: number, index: number): Token[] | undefined => tokens?.get(`${hunk}:${index}`)
  const mark = (hunk: number, index: number): Span[] | undefined => marks.get(`${hunk}:${index}`)
  const codeClass = cn(
    'shiki selectable pr-3 pl-3',
    wrap ? 'break-words whitespace-pre-wrap [overflow-wrap:anywhere]' : 'overflow-hidden whitespace-pre',
  )

  // Between hunks, and before the first: a band where the lines not shown are.
  const hunkRow = (h: HunkHeader) => <div key={`h${h.hunk}`} className="h-5 bg-muted/70" aria-hidden />

  const renderUnified = (r: UnifiedRow, i: number) => {
    const anchor: Anchor | undefined =
      r.kind === 'remove'
        ? r.oldLine
          ? { side: 'old', line: r.oldLine }
          : undefined
        : r.newLine
          ? { side: 'new', line: r.newLine }
          : undefined
    const on = inRange(marked, anchor)
    return (
      // Keyed by the line, so a comment being written stays as the changes update.
      <Fragment key={anchor ? `u:${anchor.side}:${anchor.line}` : i}>
        <div
          data-anchor={anchor ? `${anchor.side}:${anchor.line}` : undefined}
          data-kind={r.kind}
          onPointerEnter={() => enter(anchor)}
          className={cn('group/row relative grid', rowTone[r.kind], on && 'bg-primary/15')}
          style={{ gridTemplateColumns: `${numW} ${numW} 3px minmax(0,1fr)` }}
        >
          <span className="pr-1.5 text-right text-muted-foreground tabular-nums select-none">{r.oldLine ?? ''}</span>
          <span className="pr-2 text-right text-muted-foreground tabular-nums select-none">{r.newLine ?? ''}</span>
          <span className={barTone[r.kind]} />
          <span className={codeClass} data-code="">
            <Code content={r.content} tokens={tok(r.hunk, r.index)} marks={mark(r.hunk, r.index)} kind={r.kind} />
          </span>
          {commentable && anchor && (
            <AddButton onStart={() => start(anchor)} className="left-[calc(var(--w)*2-14px)]" />
          )}
        </div>
        {commentable && commentsAt([anchor])}
      </Fragment>
    )
  }

  const cellAnchor = (cell: SplitCell | undefined, pair: SplitRow, left: boolean): Anchor | undefined => {
    if (!cell) return undefined
    // A context line is commented on as the new file has it.
    if (cell.kind === 'context')
      return left ? (pair.new ? { side: 'new', line: pair.new.line } : undefined) : { side: 'new', line: cell.line }
    return { side: cell.kind === 'remove' ? 'old' : 'new', line: cell.line }
  }

  const renderCell = (cell: SplitCell | undefined, anchor: Anchor | undefined, left: boolean) => {
    const on = inRange(marked, anchor)
    if (!cell) return <div className={cn('bg-muted/50', left && 'border-r border-border/70')} />
    return (
      <div
        data-anchor={anchor ? `${anchor.side}:${anchor.line}` : undefined}
        data-kind={cell.kind}
        onPointerEnter={() => enter(anchor)}
        className={cn(
          'group/row relative grid min-w-0',
          rowTone[cell.kind],
          on && 'bg-primary/15',
          left && 'border-r border-border/70',
        )}
        style={{ gridTemplateColumns: `${numW} 3px minmax(0,1fr)` }}
      >
        <span className="pr-2 text-right text-muted-foreground tabular-nums select-none">{cell.line}</span>
        <span className={barTone[cell.kind]} />
        <span className={codeClass} data-code="">
          <Code
            content={cell.content}
            tokens={tok(cell.hunk, cell.index)}
            marks={mark(cell.hunk, cell.index)}
            kind={cell.kind}
          />
        </span>
        {commentable && anchor && <AddButton onStart={() => start(anchor)} className="left-[calc(var(--w)-14px)]" />}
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
      className={cn('relative leading-[21px]', drag && 'cursor-ns-resize select-none')}
      style={{ ['--w' as string]: numW }}
    >
      {body}
      {strays.length > 0 && (
        <div className="border-t py-0.5">
          <div className="px-3 pt-2 font-sans text-[11px] text-muted-foreground">
            {t('On lines no longer in the diff')}
          </div>
          {strays.map((c) => (
            <CommentCard key={c.id} comment={c} onRemove={onRemoveComment && (() => onRemoveComment(c.id))} />
          ))}
        </div>
      )}
      {pill && (
        <div
          className="absolute z-20 flex items-center gap-1 font-sans"
          style={{ left: Math.max(8, pill.x - 40), top: pill.y }}
        >
          {onQuote && (
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                onQuote({ side: pill.side, start: pill.start, end: pill.end }, pill.words)
                setPill(null)
                window.getSelection()?.removeAllRanges()
              }}
              className={PILL}
            >
              <TextQuote className="size-3.5 text-primary" />
              {t('Quote')}
            </button>
          )}
          {commentable && (
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setDraft({ side: pill.side, start: pill.start, end: pill.end })
                setPill(null)
                window.getSelection()?.removeAllRanges()
              }}
              className={PILL}
            >
              <Plus className="size-3.5 text-primary" />
              {t('Comment')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
