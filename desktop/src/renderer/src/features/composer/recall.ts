// What was sent, typed again: ↑ in the composer brings back the message
// before, ↓ the one after, and past the latest what was being written. In a
// conversation, its own messages; in a new one's composer, those of the
// project. They come from the conversations' records, and from a list kept
// here of what this Mac's composers sent (a command, a message to another
// model, one still queued: in no record of the conversation).
//
// ↑ is still a line up: it recalls only from the very start of the text (an
// empty composer is at its start), and while what it brought back stands
// unedited with the caret at an end of it.

import { EditorSelection, type EditorState, StateEffect, StateField, type TransactionSpec } from '@codemirror/state'
import { messageWords } from '@aries/core/text'
import type { Item } from '@aries/core/timeline'
import { isNewComposer, useApp } from '@/store/app'
import { currentProject, projectOfAgent } from '@/store/focus'
import { addChips, type ChipData, chipsOf, inlineMentionChips, type Outgoing, segments } from './doc'

// ---------------------------------------------------------------------------
// What was sent

/** A message as sent from a composer of this Mac. */
export interface Logged {
  /** As typed: put back so, its mentions are chips again. */
  text: string
  /** As its conversation's record has it, to know the two for one. */
  said: string
  /** The composer it was sent from, and its project. */
  key: string
  project?: string
  at: number
}

const LOG = 'aries.sentMessages'
const KEPT = 300
/** One longer (a log pasted) is not kept here: its conversation's record has it. */
const LONGEST = 20_000

function readLog(): Logged[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(LOG) ?? '[]')
    return Array.isArray(saved) ? (saved as Logged[]).filter((m) => typeof m?.text === 'string') : []
  } catch {
    return []
  }
}

/** The project of composer `key`: its conversation's, its workspace's, or the one picked on the New screen. */
function projectOf(key: string): string | undefined {
  const { agents, workspaces } = useApp.getState()
  if (key.startsWith('new:')) return workspaces[key.slice('new:'.length)]?.projectId
  if (isNewComposer(key)) return currentProject()
  return agents[key] && projectOfAgent(agents[key], workspaces)
}

/** Keeps `out` as sent from composer `key` once the function given back is called (the New screen may be gone by then). */
export function toLog(key: string, out: Outgoing): () => void {
  const text = out.text.trim()
  const entry = { text, said: wordsOf(out.message), key, project: projectOf(key) }
  return () => {
    if (!text || text.length > LONGEST) return
    try {
      const rest = readLog().filter((m) => m.key !== key || m.text !== text)
      localStorage.setItem(LOG, JSON.stringify([...rest, { ...entry, at: Date.now() }].slice(-KEPT)))
    } catch {
      // No room: the conversation's record still has it.
    }
  }
}

/** The words the user typed of a message sent: no quotes, notes, other conversation's words, pictures or files. */
export function wordsOf(message: string): string {
  return segments(messageWords(message))
    .map((s) => ('text' in s ? s.text : ''))
    .join('')
    .trim()
}

/** The messages of `records` and `log` in the order they were sent, each once, where it was sent last. */
export function sentTexts(records: readonly (readonly Item[])[], log: readonly Logged[]): string[] {
  const all = log.map((m) => ({ said: m.said || m.text, at: m.at }))
  for (const items of records) {
    let at = 0
    for (const i of items) {
      // Not those of a worker, another conversation or Aries itself.
      if (i.kind !== 'user' || i.source || i.from) continue
      at = (i.at && Date.parse(i.at)) || at
      const said = wordsOf(i.text)
      if (said) all.push({ said, at })
    }
  }
  const same = (said: string) => said.replace(/\s+/g, ' ')
  const typed = new Map(log.map((m) => [same(m.said || m.text), m.text]))
  const sent = new Map<string, string>()
  for (const { said } of all.sort((a, b) => a.at - b.at)) {
    const id = same(said)
    sent.delete(id)
    sent.set(id, typed.get(id) ?? said)
  }
  return [...sent.values()]
}

/** What ↑ goes back through in composer `key`, the latest last. */
export function sentFrom(key: string): string[] {
  const { agents, workspaces, timelines } = useApp.getState()
  if (!isNewComposer(key)) {
    return sentTexts(
      [timelines[key]?.items ?? []],
      readLog().filter((m) => m.key === key),
    )
  }
  const project = projectOf(key)
  return sentTexts(
    Object.values(agents)
      .filter((a) => !!project && projectOfAgent(a, workspaces) === project)
      // A worker's messages are its lead's.
      .filter((a) => !a.lineage)
      .map((a) => timelines[a.id]?.items ?? []),
    readLog().filter((m) => m.project === project),
  )
}

// ---------------------------------------------------------------------------
// In the editor

interface Recall {
  /** What was sent when it began: a message that comes meanwhile moves nothing. */
  texts: string[]
  /** The one shown. */
  at: number
  /** What was being written, for ↓ past the latest. */
  draft: { text: string; chips: { from: number; to: number; data: ChipData }[] }
}

const setRecall = StateEffect.define<Recall | null>()

/** The message brought back, for as long as it stands as it was sent: an edit makes it the text being written. */
export const recallField = StateField.define<Recall | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setRecall)) return e.value
    return tr.docChanged ? null : value
  },
})

export const recalling = (state: EditorState): boolean => !!state.field(recallField, false)

function show(state: EditorState, recall: Recall): TransactionSpec {
  const text = recall.texts[recall.at]
  return {
    changes: { from: 0, to: state.doc.length, insert: text },
    effects: [setRecall.of(recall), ...inlineMentionChips(text)],
    selection: EditorSelection.cursor(text.length),
    scrollIntoView: true,
  }
}

/** The edit ↑ (`up`) or ↓ makes; null when it is the caret's to move. `sent` is asked only when a recall begins. */
export function recallSpec(state: EditorState, up: boolean, sent: () => string[]): TransactionSpec | null {
  const { empty, head } = state.selection.main
  if (!empty) return null
  const now = state.field(recallField)
  const end = head === state.doc.length
  if (now) {
    if (up) return (end || head === 0) && now.at > 0 ? show(state, { ...now, at: now.at - 1 }) : null
    if (!end) return null
    if (now.at < now.texts.length - 1) return show(state, { ...now, at: now.at + 1 })
    const { text, chips } = now.draft
    return {
      changes: { from: 0, to: state.doc.length, insert: text },
      effects: [setRecall.of(null), addChips.of(chips)],
      selection: EditorSelection.cursor(text.length),
      scrollIntoView: true,
    }
  }
  if (!up || head !== 0) return null
  const chips = chipsOf(state)
  // A picture or file goes with its chip: it stays where it is.
  if (chips.some((c) => c.data.kind === 'attachment')) return null
  const text = state.doc.toString()
  const texts = sent()
  // What is written is the latest itself (a message given back): the one before it.
  if (texts.at(-1) === text.trim()) texts.pop()
  return texts.length ? show(state, { texts, at: texts.length - 1, draft: { text, chips } }) : null
}
