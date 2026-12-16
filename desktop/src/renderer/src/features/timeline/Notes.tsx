// Notes on a reply: words chosen in a
// reply offer "Note" over them; pressed, a card opens there with the words
// quoted and a field for what to say about them. The notes wait over the
// composer as an "N notes" chip, go ahead of the next message
// (`withNotes`), and show as the same chip on the message sent.

import { MessageSquare, Pencil, X } from 'lucide-react'
import { type RefObject, useEffect, useRef, useState } from 'react'
import { t, tf } from '@/i18n'
import { cn } from '@/lib/utils'
import { viewOf } from '../composer/editor'
import { addNote, removeNote, setNote, useTimelineUi } from './store'
import type { Note } from '@aries/core/text'

const countLabel = (n: number) => (n === 1 ? t('1 note') : tf('{} notes', n))
const draftsLabel = (n: number) => (n === 1 ? t('1 draft') : tf('{} drafts', n))

/** The chip that stands for notes: "2 notes · 1 draft". */
function Chip({
  notes,
  drafts,
  small,
  onClick,
}: {
  notes: number
  drafts: number
  small?: boolean
  onClick: () => void
}) {
  const label =
    notes && drafts ? `${countLabel(notes)} · ${draftsLabel(drafts)}` : notes ? countLabel(notes) : draftsLabel(drafts)
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className={cn(
        'flex items-center gap-1.5 rounded-[9px] border bg-foreground/[0.04] px-2.5 select-none hover:bg-foreground/[0.08]',
        small ? 'h-6' : 'h-7',
      )}
    >
      <MessageSquare className="size-[13px] text-muted-foreground" />
      {notes > 0 && (
        <span className={cn('text-foreground', small ? 'text-[12px]' : 'text-[14px]')}>{countLabel(notes)}</span>
      )}
      {notes > 0 && drafts > 0 && <span className="text-[12px] text-(--fg-faint)">·</span>}
      {drafts > 0 && (
        <span className={cn('text-muted-foreground', small ? 'text-[12px]' : 'text-[14px]')}>
          {draftsLabel(drafts)}
        </span>
      )}
    </button>
  )
}

const Quote = ({ text, lines = 2, size = 'sm' }: { text: string; lines?: number; size?: 'sm' | 'base' }) => (
  <div className="border-l-2 border-(--border-strong) pl-2">
    <p
      className={cn('text-muted-foreground', size === 'sm' ? 'text-[12px] leading-[18px]' : 'text-[14px] leading-5')}
      style={{ display: '-webkit-box', WebkitLineClamp: lines, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}
    >
      {text}
    </p>
  </div>
)

/** One note as a list shows it: its words quoted, the comment under them; a draft's dashed. */
function NoteRow({ note, onRemove }: { note: Note; onRemove?: () => void }) {
  return (
    <div
      className={cn(
        'flex items-start gap-2 rounded-lg px-2 py-1.5 text-left',
        note.draft ? 'border border-dashed border-(--border-strong)' : 'bg-foreground/[0.04]',
      )}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-[3px]">
        <Quote text={note.quote} />
        {(note.comment || note.draft) && (
          <div className="flex items-center gap-1.5">
            {note.draft && <Pencil className="size-3 text-(--fg-faint)" />}
            <span
              className={cn(
                'flex-1 text-[12px] leading-[18px]',
                note.draft ? 'text-muted-foreground' : 'text-foreground',
              )}
            >
              {note.comment}
            </span>
          </div>
        )}
      </div>
      {onRemove && (
        <span
          role="button"
          aria-label={t('Remove note')}
          title={t('Remove note')}
          onClick={(e) => {
            e.stopPropagation()
            onRemove()
          }}
          className="-mt-[3px] -mr-1 flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-(--hl)"
        >
          <X className="size-3.5" />
        </span>
      )}
    </div>
  )
}

/** A draft written on again: Return makes it a note, Escape drops it, let go it stays a draft. */
function DraftEditor({ agentId, index, note, done }: { agentId: string; index: number; note: Note; done: () => void }) {
  const [typed, setTyped] = useState(note.comment)
  const settled = useRef(false)
  return (
    <div className="flex flex-col gap-[3px] rounded-lg border border-dashed border-(--border-strong) px-2 py-1.5">
      <Quote text={note.quote} />
      <div className="flex items-center gap-1.5">
        <Pencil className="size-3 text-(--fg-faint)" />
        <input
          autoFocus
          value={typed}
          placeholder={t('Reply')}
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              settled.current = true
              setNote(agentId, index, { quote: note.quote, comment: typed.trim(), draft: false })
              done()
            } else if (e.key === 'Escape') {
              e.stopPropagation()
              settled.current = true
              removeNote(agentId, index)
              done()
            }
          }}
          onBlur={() => {
            if (settled.current) return
            setNote(agentId, index, { quote: note.quote, comment: typed.trim(), draft: true })
            done()
          }}
          className="h-5 flex-1 bg-transparent text-[12px] text-foreground outline-none placeholder:text-(--fg-faint)"
        />
      </div>
    </div>
  )
}

const NO_NOTES: Note[] = []

/** The notes waiting for the next message, over the composer: a chip, and pressed, their list. */
export function ComposerNotes({ agentId }: { agentId: string }) {
  const notes = useTimelineUi((s) => s.notes[agentId] ?? NO_NOTES)
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState<number | null>(null)
  if (!notes.length) return null
  const drafts = notes.filter((n) => n.draft).length
  return (
    <div className="mb-1.5 flex w-full flex-col gap-1.5" data-testid="composer-notes">
      <div className="flex">
        <Chip
          notes={notes.length - drafts}
          drafts={drafts}
          onClick={() => {
            setEditing(null)
            setOpen(!open)
          }}
        />
      </div>
      {open && (
        <div className="flex flex-col gap-1.5">
          {notes.map((note, i) =>
            editing === i && note.draft ? (
              <DraftEditor key={i} agentId={agentId} index={i} note={note} done={() => setEditing(null)} />
            ) : note.draft ? (
              <button
                key={i}
                type="button"
                aria-label={t('Draft · not sent')}
                onClick={() => setEditing(i)}
                className="rounded-lg hover:bg-(--hl)"
              >
                <NoteRow note={note} onRemove={() => removeNote(agentId, i)} />
              </button>
            ) : (
              <NoteRow key={i} note={note} onRemove={() => removeNote(agentId, i)} />
            ),
          )}
        </div>
      )}
    </div>
  )
}

/** A sent message's notes: the chip over its bubble, pressed, their list. */
export function SentNotes({ notes }: { notes: Note[] }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="flex flex-col items-end gap-1.5">
      <Chip notes={notes.length} drafts={0} small onClick={() => setOpen(!open)} />
      {open && (
        <div className="flex max-w-[480px] flex-col gap-1.5">
          {notes.map((n, i) => (
            <NoteRow key={i} note={n} />
          ))}
        </div>
      )}
    </div>
  )
}

/** Where chosen words stand in their reply: the top of their first line, the bottom of their last, their middle across. */
interface Anchor {
  top: number
  bottom: number
  center: number
}

const GAP = 6
const CARD_W = 440
const CARD_H = 124

/**
 * The words chosen in `root` now, and where (`null`: none, or not in it). In
 * a conversation, at least some of them a reply's: from one reply into the
 * next, the lines of steps between them chosen with them (their words are
 * not the selection's, `select-none`).
 */
export function chosenIn(root: HTMLElement): { words: string; at: Anchor } | null {
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null
  const range = sel.getRangeAt(0)
  if (!root.contains(range.commonAncestorContainer)) return null
  const replies = root.querySelectorAll('[data-testid="assistant-message"]')
  if (replies.length && !Array.from(replies).some((r) => range.intersectsNode(r))) return null
  const words = sel.toString().trim()
  if (!words) return null
  const box = range.getBoundingClientRect()
  const me = root.getBoundingClientRect()
  return {
    words,
    at: { top: box.top - me.top, bottom: box.bottom - me.top, center: box.left + box.width / 2 - me.left },
  }
}

/**
 * Over a reply: "Note" over the words chosen in it, and the card a press
 * on it opens there. Return in the card makes a note; Escape drops it;
 * let go with words typed, it stays a draft in the composer.
 */
export function NoteLayer({ agentId, root }: { agentId: string; root: RefObject<HTMLDivElement | null> }) {
  const [offer, setOffer] = useState<{ words: string; at: Anchor } | null>(null)
  const [card, setCard] = useState<{ words: string; at: Anchor } | null>(null)
  const [typed, setTyped] = useState('')
  const settled = useRef(false)
  useEffect(() => {
    const el = root.current
    if (!el) return
    let upTimer: ReturnType<typeof setTimeout> | null = null
    let clearTimer: ReturnType<typeof setTimeout> | null = null
    // Once the drag that chose them ends, not at each word.
    const up = () => {
      if (upTimer) clearTimeout(upTimer)
      upTimer = setTimeout(() => {
        upTimer = null
        setOffer(chosenIn(el))
      }, 0)
    }
    const change = () => {
      const now = chosenIn(el)
      if (!now) {
        if (clearTimer) clearTimeout(clearTimer)
        clearTimer = setTimeout(() => {
          clearTimer = null
          setOffer((o) => (chosenIn(el) ? o : null))
        }, 400)
      } else if (clearTimer) {
        clearTimeout(clearTimer)
        clearTimer = null
      }
    }
    el.addEventListener('mouseup', up)
    document.addEventListener('selectionchange', change)
    return () => {
      if (upTimer) clearTimeout(upTimer)
      if (clearTimer) clearTimeout(clearTimer)
      el.removeEventListener('mouseup', up)
      document.removeEventListener('selectionchange', change)
    }
  }, [root])
  const width = root.current?.clientWidth ?? CARD_W
  const left = (center: number, w: number) => Math.max(0, Math.min(center - w / 2, width - w))
  const close = () => {
    settled.current = true
    setCard(null)
    setTyped('')
  }
  return (
    <>
      {offer && !card && (
        <button
          type="button"
          aria-label={t('Note')}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            settled.current = false
            setCard(offer)
            setOffer(null)
          }}
          className="absolute z-20 flex h-7 items-center gap-1.5 rounded-lg border bg-popover px-2.5 shadow-md select-none hover:border-(--border-strong) hover:bg-(--surface3)"
          style={{ left: left(offer.at.center, 76), top: Math.max(-34, offer.at.top - 28 - GAP) }}
          data-find-skip=""
        >
          <MessageSquare className="size-[13px] text-foreground" />
          <span className="text-[12px] font-medium text-foreground">{t('Note')}</span>
        </button>
      )}
      {card && (
        <div
          data-find-skip=""
          className="absolute z-20 flex flex-col gap-2 rounded-2xl border bg-popover px-4 py-3 shadow-lg select-none"
          style={{
            left: left(card.at.center, Math.min(CARD_W, width)),
            top: card.at.top - CARD_H - GAP >= 0 ? card.at.top - CARD_H - GAP : card.at.bottom + GAP,
            width: Math.min(CARD_W, Math.max(240, width)),
          }}
        >
          <Quote text={card.words} lines={3} size="base" />
          <input
            autoFocus
            value={typed}
            placeholder={t('Reply')}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                // Focus moves mid-keydown, so without this the Return's
                // default action lands in the message box as a new line.
                e.preventDefault()
                addNote(agentId, { quote: card.words, comment: typed.trim(), draft: false })
                close()
                // Back to the message box: Return there sends the note.
                viewOf(agentId)?.focus()
              } else if (e.key === 'Escape') {
                e.stopPropagation()
                close()
                viewOf(agentId)?.focus()
              }
            }}
            onBlur={() => {
              if (settled.current) return
              if (typed.trim()) addNote(agentId, { quote: card.words, comment: typed.trim(), draft: true })
              close()
            }}
            className="h-7 bg-transparent text-[15px] text-foreground outline-none placeholder:text-(--fg-faint)"
          />
        </div>
      )}
    </>
  )
}
