import { FileWarning, Pencil, Plus, TextQuote, Trash2 } from 'lucide-react'
import { type KeyboardEvent, memo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
} from '@aries/core/diffRows'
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

export interface MarkedSegment {
  text: string
  style?: Record<string, string>
  marked: boolean
}

const NO_COMMENTS: LineComment[] = []

const anchorKey = (side: Side, line: number): string => `${side}:${line}`

const inRange = (r: LineRange | null, a: Anchor | undefined) =>
  !!r && !!a && r.side === a.side && a.line >= r.start && a.line <= r.end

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
  'flex h-7 items-center gap-1.5 rounded-full border bg-popover px-2.5 text-xs font-medium shadow-md hover:bg-accent'

export function linesLabel(r: { start: number; end: number }): string {
  return r.start === r.end ? tf('Line {}', r.start) : tf('Lines {}–{}', r.start, r.end)
}

export function splitMarkedTokens(pieces: readonly Token[], marks: readonly Span[]): MarkedSegment[] {
  const out: MarkedSegment[] = []
  let at = 0
  let mi = 0
  for (let p = 0; p < pieces.length; p++) {
    const tok = pieces[p]
    let from = 0
    while (from < tok.content.length) {
      const pos = at + from
      while (mi < marks.length && marks[mi][1] <= pos) mi++
      const cur = mi < marks.length ? marks[mi] : undefined
      const inside = !!cur && pos >= cur[0]
      const next = inside ? cur[1] : cur ? cur[0] : Number.POSITIVE_INFINITY
      const to = Math.min(tok.content.length, next - at)
      out.push({ text: tok.content.slice(from, to), style: tok.style, marked: inside })
      from = to
    }
    at += tok.content.length
  }
  return out
}

export function indexCommentsByAnchor(comments: readonly LineComment[]): Map<string, LineComment[]> {
  const map = new Map<string, LineComment[]>()
  for (let i = 0; i < comments.length; i++) {
    const c = comments[i]
    const k = anchorKey(c.side, c.end)
    const bucket = map.get(k)
    if (bucket) bucket.push(c)
    else map.set(k, [c])
  }
  return map
}

const Code = memo(function Code({
  content,
  tokens,
  marks,
  kind,
}: {
  content: string
  tokens?: Token[]
  marks?: Span[]
  kind: LineKind
}) {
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
  const segs = splitMarkedTokens(pieces, marks)
  return (
    <>
      {segs.map((seg, i) =>
        seg.marked ? (
          <mark key={i} style={seg.style} className={cn('rounded-[2px] text-inherit', wordTone[kind])}>
            {seg.text}
          </mark>
        ) : (
          <span key={i} style={seg.style}>
            {seg.text}
          </span>
        ),
      )}
    </>
  )
})

export function DiffNotice({ icon, children }: { icon?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-center justify-center gap-2 px-4 py-6 font-sans text-sm text-muted-foreground">
      {icon ?? <FileWarning className="size-(--icon-md) opacity-70" />}
      {children}
    </div>
  )
}

function CommentCard({ comment, onRemove }: { comment: LineComment; onRemove?: () => void }) {
  return (
    <div className="mx-3 my-2 flex max-w-[640px] items-start gap-2 rounded-lg border border-foreground/10 bg-popover/95 p-3">
      <span className="flex size-[22px] shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary">
        <Pencil className="size-(--icon-xs)" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="text-2xs font-semibold text-muted-foreground">
          {linesLabel(comment)}
          {comment.side === 'old' && ` ${t('(old)')}`}
        </div>
        <div className="selectable text-xs break-words whitespace-pre-wrap text-foreground">{comment.text}</div>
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
          <Trash2 className="size-(--icon-md)" />
        </Button>
      )}
    </div>
  )
}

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
      <div className="text-2xs font-semibold text-muted-foreground">
        {linesLabel(range)}
        {range.side === 'old' && ` ${t('(old)')}`}
      </div>
      <input
        ref={ref}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder={t('Leave a comment for the agent')}
        className="selectable h-8 w-full rounded-md border border-input bg-background px-3 text-base outline-none placeholder:text-muted-foreground/70 focus:border-ring focus:ring-3 focus:ring-ring/25"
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
      <Plus className="size-(--icon-xs)" strokeWidth={2.5} />
    </button>
  )
}

function RowComments({
  comments,
  draft,
  canRemove,
  onRemove,
  onSaveDraft,
  onCancelDraft,
}: {
  comments: readonly LineComment[]
  draft: LineRange | null
  canRemove: boolean
  onRemove: (id: string) => void
  onSaveDraft: (range: LineRange, text: string) => void
  onCancelDraft: () => void
}) {
  if (!comments.length && !draft) return null
  return (
    <div className="py-0.5">
      {comments.map((c) => (
        <CommentCard key={c.id} comment={c} onRemove={canRemove ? () => onRemove(c.id) : undefined} />
      ))}
      {draft && <CommentDraft range={draft} onCancel={onCancelDraft} onSave={(text) => onSaveDraft(draft, text)} />}
    </div>
  )
}

function unifiedAnchorOf(r: UnifiedRow): Anchor | undefined {
  return r.kind === 'remove'
    ? r.oldLine
      ? { side: 'old', line: r.oldLine }
      : undefined
    : r.newLine
      ? { side: 'new', line: r.newLine }
      : undefined
}

function splitCellAnchor(cell: SplitCell | undefined, pair: SplitRow, left: boolean): Anchor | undefined {
  if (!cell) return undefined
  if (cell.kind === 'context')
    return left ? (pair.new ? { side: 'new', line: pair.new.line } : undefined) : { side: 'new', line: cell.line }
  return { side: cell.kind === 'remove' ? 'old' : 'new', line: cell.line }
}

const UnifiedDiffRow = memo(function UnifiedDiffRow({
  row,
  tokens,
  marks,
  numW,
  codeClass,
  marked,
  commentable,
  comments,
  draft,
  canRemove,
  onStart,
  onEnter,
  onRemove,
  onSaveDraft,
  onCancelDraft,
}: {
  row: UnifiedRow
  tokens?: Token[]
  marks?: Span[]
  numW: string
  codeClass: string
  marked: boolean
  commentable: boolean
  comments: readonly LineComment[]
  draft: LineRange | null
  canRemove: boolean
  onStart: (side: Side, line: number) => void
  onEnter: (side: Side, line: number) => void
  onRemove: (id: string) => void
  onSaveDraft: (range: LineRange, text: string) => void
  onCancelDraft: () => void
}) {
  const anchor = unifiedAnchorOf(row)
  return (
    <>
      <div
        data-anchor={anchor ? anchorKey(anchor.side, anchor.line) : undefined}
        data-kind={row.kind}
        onPointerEnter={anchor ? () => onEnter(anchor.side, anchor.line) : undefined}
        className={cn('group/row relative grid', rowTone[row.kind], marked && 'bg-primary/15')}
        style={{ gridTemplateColumns: `${numW} ${numW} 3px minmax(0,1fr)` }}
      >
        <span className="pr-1.5 text-right text-muted-foreground tabular-nums select-none">{row.oldLine ?? ''}</span>
        <span className="pr-2 text-right text-muted-foreground tabular-nums select-none">{row.newLine ?? ''}</span>
        <span className={barTone[row.kind]} />
        <span className={codeClass} data-code="">
          <Code content={row.content} tokens={tokens} marks={marks} kind={row.kind} />
        </span>
        {commentable && anchor && (
          <AddButton onStart={() => onStart(anchor.side, anchor.line)} className="left-[calc(var(--w)*2-14px)]" />
        )}
      </div>
      {commentable && (
        <RowComments
          comments={comments}
          draft={draft}
          canRemove={canRemove}
          onRemove={onRemove}
          onSaveDraft={onSaveDraft}
          onCancelDraft={onCancelDraft}
        />
      )}
    </>
  )
})

const SplitDiffRow = memo(function SplitDiffRow({
  row,
  oldTokens,
  newTokens,
  oldMarks,
  newMarks,
  numW,
  codeClass,
  markedOld,
  markedNew,
  commentable,
  commentsOld,
  commentsNew,
  draft,
  canRemove,
  onStart,
  onEnter,
  onRemove,
  onSaveDraft,
  onCancelDraft,
}: {
  row: SplitRow
  oldTokens?: Token[]
  newTokens?: Token[]
  oldMarks?: Span[]
  newMarks?: Span[]
  numW: string
  codeClass: string
  markedOld: boolean
  markedNew: boolean
  commentable: boolean
  commentsOld: readonly LineComment[]
  commentsNew: readonly LineComment[]
  draft: LineRange | null
  canRemove: boolean
  onStart: (side: Side, line: number) => void
  onEnter: (side: Side, line: number) => void
  onRemove: (id: string) => void
  onSaveDraft: (range: LineRange, text: string) => void
  onCancelDraft: () => void
}) {
  const a = splitCellAnchor(row.old, row, true)
  const b = splitCellAnchor(row.new, row, false)
  const renderCell = (
    cell: SplitCell | undefined,
    anchor: Anchor | undefined,
    left: boolean,
    on: boolean,
    tokens: Token[] | undefined,
    marks: Span[] | undefined,
  ) => {
    if (!cell) return <div className={cn('bg-muted/50', left && 'border-r border-border/70')} />
    return (
      <div
        data-anchor={anchor ? anchorKey(anchor.side, anchor.line) : undefined}
        data-kind={cell.kind}
        onPointerEnter={anchor ? () => onEnter(anchor.side, anchor.line) : undefined}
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
          <Code content={cell.content} tokens={tokens} marks={marks} kind={cell.kind} />
        </span>
        {commentable && anchor && (
          <AddButton onStart={() => onStart(anchor.side, anchor.line)} className="left-[calc(var(--w)-14px)]" />
        )}
      </div>
    )
  }
  const combined =
    commentsOld.length === 0 ? commentsNew : commentsNew.length === 0 ? commentsOld : [...commentsOld, ...commentsNew]
  return (
    <>
      <div className="grid grid-cols-2">
        {renderCell(row.old, a, true, markedOld, oldTokens, oldMarks)}
        {renderCell(row.new, b, false, markedNew, newTokens, newMarks)}
      </div>
      {commentable && (
        <RowComments
          comments={combined}
          draft={draft}
          canRemove={canRemove}
          onRemove={onRemove}
          onSaveDraft={onSaveDraft}
          onCancelDraft={onCancelDraft}
        />
      )}
    </>
  )
})

export function DiffView({
  file,
  layout,
  comments = NO_COMMENTS,
  onComment,
  onRemoveComment,
  onQuote,
  wrap = true,
}: {
  file: DiffFile
  layout: 'unified' | 'split'
  comments?: LineComment[]
  onComment?: (range: LineRange, text: string) => void
  onQuote?: (range: LineRange, words: string) => void
  onRemoveComment?: (id: string) => void
  wrap?: boolean
}) {
  const tokens = useTokens(file)
  const marks = useMemo(() => wordMarks(file), [file])
  const [draft, setDraft] = useState<LineRange | null>(null)
  const [drag, setDrag] = useState<{ side: Side; from: number; to: number } | null>(null)
  const [pill, setPill] = useState<(LineRange & { x: number; y: number; words: string }) | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const commentable = !!onComment
  const canRemove = !!onRemoveComment
  const selectable = commentable || !!onQuote

  const dragRef = useRef(drag)
  dragRef.current = drag
  const onCommentRef = useRef(onComment)
  onCommentRef.current = onComment
  const onRemoveRef = useRef(onRemoveComment)
  onRemoveRef.current = onRemoveComment

  useEffect(() => {
    if (!drag) return
    const up = () => {
      setDraft({ side: drag.side, start: Math.min(drag.from, drag.to), end: Math.max(drag.from, drag.to) })
      setDrag(null)
    }
    window.addEventListener('pointerup', up)
    return () => window.removeEventListener('pointerup', up)
  }, [drag])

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

  const onStart = useCallback((side: Side, line: number) => {
    setPill(null)
    setDrag({ side, from: line, to: line })
  }, [])

  const onEnter = useCallback((side: Side, line: number) => {
    const cur = dragRef.current
    if (cur && cur.side === side && cur.to !== line) setDrag({ ...cur, to: line })
  }, [])

  const onRemove = useCallback((id: string) => {
    onRemoveRef.current?.(id)
  }, [])

  const onSaveDraft = useCallback((range: LineRange, text: string) => {
    onCommentRef.current?.(range, text)
    setDraft(null)
  }, [])

  const onCancelDraft = useCallback(() => {
    setDraft(null)
  }, [])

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
  const commentsByAnchor = useMemo(() => indexCommentsByAnchor(comments), [comments])

  const strays = useMemo(() => {
    if (!comments.length) return NO_COMMENTS
    const valid = new Set<string>()
    if (layout === 'unified') {
      for (const r of unified) {
        if (r.type !== 'line') continue
        const a = unifiedAnchorOf(r)
        if (a) valid.add(anchorKey(a.side, a.line))
      }
    } else {
      for (const r of split) {
        if (r.type !== 'pair') continue
        const a = splitCellAnchor(r.old, r, true)
        const b = splitCellAnchor(r.new, r, false)
        if (a) valid.add(anchorKey(a.side, a.line))
        if (b) valid.add(anchorKey(b.side, b.line))
      }
    }
    return comments.filter((c) => !valid.has(anchorKey(c.side, c.end)))
  }, [comments, layout, unified, split])

  if (file.status === 'binary') return <DiffNotice>{t('Binary file not shown')}</DiffNotice>
  if (file.status === 'too_large') {
    return (
      <DiffNotice>
        {t('This diff is too large to show here')}
        {file.additions + file.deletions > 0 && (
          <span className="font-mono text-xs">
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
  const codeClass = cn(
    'shiki selectable pr-3 pl-3',
    wrap ? 'break-words whitespace-pre-wrap [overflow-wrap:anywhere]' : 'overflow-hidden whitespace-pre',
  )

  const hunkRow = (h: HunkHeader) => <div key={`h${h.hunk}`} className="h-5 bg-muted/70" aria-hidden />

  const body =
    layout === 'unified'
      ? unified.map((r, i) => {
          if (r.type === 'hunk') return hunkRow(r)
          const anchor = unifiedAnchorOf(r)
          const k = anchor ? anchorKey(anchor.side, anchor.line) : ''
          const rowComments = commentable && k ? (commentsByAnchor.get(k) ?? NO_COMMENTS) : NO_COMMENTS
          const rowDraft =
            commentable && draft && anchor && draft.side === anchor.side && draft.end === anchor.line ? draft : null
          const rowKey = `${r.hunk}:${r.index}`
          return (
            <UnifiedDiffRow
              key={anchor ? `u:${k}` : i}
              row={r}
              tokens={tokens?.get(rowKey)}
              marks={marks.get(rowKey)}
              numW={numW}
              codeClass={codeClass}
              marked={inRange(marked, anchor)}
              commentable={commentable}
              comments={rowComments}
              draft={rowDraft}
              canRemove={canRemove}
              onStart={onStart}
              onEnter={onEnter}
              onRemove={onRemove}
              onSaveDraft={onSaveDraft}
              onCancelDraft={onCancelDraft}
            />
          )
        })
      : split.map((r) => {
          if (r.type === 'hunk') return hunkRow(r)
          const a = splitCellAnchor(r.old, r, true)
          const b = splitCellAnchor(r.new, r, false)
          const ka = a ? anchorKey(a.side, a.line) : ''
          const kb = b ? anchorKey(b.side, b.line) : ''
          const commentsOld = commentable && ka ? (commentsByAnchor.get(ka) ?? NO_COMMENTS) : NO_COMMENTS
          const commentsNew = commentable && kb && kb !== ka ? (commentsByAnchor.get(kb) ?? NO_COMMENTS) : NO_COMMENTS
          const rowDraft =
            commentable &&
            draft &&
            ((a && draft.side === a.side && draft.end === a.line) ||
              (b && draft.side === b.side && draft.end === b.line))
              ? draft
              : null
          const oldKey = r.old ? `${r.old.hunk}:${r.old.index}` : ''
          const newKey = r.new ? `${r.new.hunk}:${r.new.index}` : ''
          return (
            <SplitDiffRow
              key={`p:${a?.side}:${a?.line}:${b?.side}:${b?.line}`}
              row={r}
              oldTokens={oldKey ? tokens?.get(oldKey) : undefined}
              newTokens={newKey ? tokens?.get(newKey) : undefined}
              oldMarks={oldKey ? marks.get(oldKey) : undefined}
              newMarks={newKey ? marks.get(newKey) : undefined}
              numW={numW}
              codeClass={codeClass}
              markedOld={inRange(marked, a)}
              markedNew={inRange(marked, b)}
              commentable={commentable}
              commentsOld={commentsOld}
              commentsNew={commentsNew}
              draft={rowDraft}
              canRemove={canRemove}
              onStart={onStart}
              onEnter={onEnter}
              onRemove={onRemove}
              onSaveDraft={onSaveDraft}
              onCancelDraft={onCancelDraft}
            />
          )
        })

  return (
    <div
      ref={box}
      onMouseUp={onMouseUp}
      className={cn('relative', drag && 'cursor-ns-resize select-none')}
      style={{ ['--w' as string]: numW }}
    >
      {body}
      {strays.length > 0 && (
        <div className="border-t py-0.5">
          <div className="px-3 pt-2 font-sans text-2xs text-muted-foreground">
            {t('On lines no longer in the diff')}
          </div>
          {strays.map((c) => (
            <CommentCard key={c.id} comment={c} onRemove={canRemove ? () => onRemove(c.id) : undefined} />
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
              <TextQuote className="size-(--icon-sm) text-primary" />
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
              <Plus className="size-(--icon-sm) text-primary" />
              {t('Comment')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
