// The composer's document: text with inline chips: an attachment chip stands for a picture or file
// waiting to go with the message (by id: the bytes stay in the store), a
// mention chip for an `@` path or another conversation. Kept in a
// CodeMirror state: an attachment is one object character (U+FFFC) the
// chip covers, a mention its `@path` text; the chips are ranges mapped
// through every edit, drawn as widgets and stepped over whole.
//
// The message is the document read in order (`outgoing`): text as typed,
// a mention as `@path` (another conversation as `《its name》`, its words
// after the message), an attachment out of the text and into the
// message's pictures and files, named `[name]` where it stood.

import {
  EditorSelection,
  EditorState,
  type Extension,
  Facet,
  RangeSet,
  RangeValue,
  StateEffect,
  StateField,
  type Transaction,
} from '@codemirror/state'

import { MODEL_MENTION_PREFIX, modelMentionPath, parseModelMentionPath } from '@aries/core/mentions'

/** What an attachment chip reads as in the document's text. */
export const OBJECT = '￼'
/** A mention's path that names another conversation: this, then its agent's id. */
export const CONVERSATION = 'conversation:'
/** A mention's path that addresses another ready model/provider: `model:codex` or `model:codex:gpt-5.4`. */
export const MODEL = MODEL_MENTION_PREFIX
export { modelMentionPath, parseModelMentionPath }

export type ChipData =
  | { kind: 'attachment'; id: string; type: 'image' | 'file'; name: string; mime: string }
  | { kind: 'mention'; path: string; dir: boolean }

export class ChipMark extends RangeValue {
  constructor(readonly data: ChipData) {
    super()
  }
  // Text typed at either edge stays outside the chip.
  startSide = 1
  endSide = -1
  eq(other: RangeValue): boolean {
    if (!(other instanceof ChipMark)) return false
    const a = this.data
    const b = other.data
    if (a.kind !== b.kind) return false
    if (a.kind === 'mention' && b.kind === 'mention') return a.path === b.path && a.dir === b.dir
    if (a.kind === 'attachment' && b.kind === 'attachment') {
      return a.id === b.id && a.type === b.type && a.name === b.name && a.mime === b.mime
    }
    return false
  }
}

/** Chips put in at `from..to` (the range already holds their text). */
export const addChips = StateEffect.define<{ from: number; to: number; data: ChipData }[]>({
  map: (list, mapping) => list.map((c) => ({ ...c, from: mapping.mapPos(c.from, 1), to: mapping.mapPos(c.to, -1) })),
})

/** The composer a state belongs to: its key (`agent id`, `new:<workspace>`, `new`). */
export const composerKey = Facet.define<string, string>({ combine: (v) => v[0] ?? '' })

const chipText = (d: ChipData): string => (d.kind === 'attachment' ? OBJECT : `@${d.path}`)

export const chipField = StateField.define<RangeSet<ChipMark>>({
  create: () => RangeSet.empty,
  update(chips, tr: Transaction) {
    let next = chips.map(tr.changes)
    for (const e of tr.effects) {
      if (e.is(addChips)) {
        // A chip already there stays the only one (a second would break their order).
        const fresh = e.value.filter((c, i, all) => {
          if (all.findIndex((o) => o.from === c.from && o.to === c.to) !== i) return false
          let taken = false
          next.between(c.from, c.to, (from, to) => {
            if (from === c.from && to === c.to) {
              taken = true
              return false
            }
          })
          return !taken
        })
        if (fresh.length)
          next = next.update({ add: fresh.map((c) => new ChipMark(c.data).range(c.from, c.to)), sort: true })
      }
    }
    if (!tr.docChanged && next === chips) return chips
    // One whose text was edited (or deleted) is a chip no more.
    const doc = tr.state.doc
    return next.update({
      filter: (from, to, mark) => to > from && to <= doc.length && doc.sliceString(from, to) === chipText(mark.data),
    })
  },
})

/**
 * For undo and redo: the chips an edit deletes come back with the text it
 * took (`invertedEffects` of `@codemirror/commands`).
 */
export function deletedChips(tr: Transaction): StateEffect<{ from: number; to: number; data: ChipData }[]>[] {
  if (!tr.docChanged) return []
  const gone: { from: number; to: number; data: ChipData }[] = []
  tr.startState.field(chipField).between(0, tr.startState.doc.length, (from, to, mark) => {
    // Text taken from it, or put inside it; text typed at its edge leaves it whole.
    let hit = false
    tr.changes.iterChangedRanges((fromA, toA) => {
      if (fromA < to && toA > from && (toA > fromA || fromA > from)) hit = true
    })
    if (hit || tr.changes.mapPos(from, 1) >= tr.changes.mapPos(to, -1)) gone.push({ from, to, data: mark.data })
  })
  return gone.length ? [addChips.of(gone)] : []
}

/** The chips of a state, in order, with where they stand. */
export function chipsOf(state: EditorState): { from: number; to: number; data: ChipData }[] {
  const out: { from: number; to: number; data: ChipData }[] = []
  state.field(chipField).between(0, state.doc.length, (from, to, mark) => {
    out.push({ from, to, data: mark.data })
  })
  // `between` walks one layer after another, so ranges in two layers would come out of order.
  return out.sort((a, b) => a.from - b.from || a.to - b.to)
}

export interface Outgoing {
  /** The text as typed: mentions as `@path`, attachments left out (the draft as text). */
  text: string
  /** The attachments' ids, in order. */
  attachments: string[]
  /** As it is sent: each attachment a `[name]` where it stood, another conversation `《its name》`. */
  message: string
  /** The other conversations mentioned (agent ids). */
  conversations: string[]
}

/** Nothing to send: no text but white space, no attachment. */
export const isEmpty = (o: Outgoing): boolean => !o.text.trim() && o.attachments.length === 0

/** A chip's name as the message has it in brackets. */
export const bracketName = (name: string): string => name.replace(/[[\]\n]/g, ' ').trim()

/** The message `state` makes (`nameOf` names another conversation; `modelNameOf` formats an `@model:` chip path). */
export function outgoing(
  state: EditorState,
  nameOf: (agentId: string) => string = () => '',
  modelNameOf: (path: string) => string = (path) => {
    const parsed = parseModelMentionPath(path)
    return parsed ? (parsed.model ? `${parsed.provider}:${parsed.model}` : parsed.provider) : path
  },
): Outgoing {
  const doc = state.doc.toString()
  const out: Outgoing = { text: '', attachments: [], message: '', conversations: [] }
  let at = 0
  const plain = (s: string) => {
    const t = s.replaceAll(OBJECT, '')
    out.text += t
    out.message += t
  }
  for (const c of chipsOf(state)) {
    plain(doc.slice(at, c.from))
    at = c.to
    if (c.data.kind === 'attachment') {
      out.attachments.push(c.data.id)
      out.message += `[${bracketName(c.data.name)}]`
    } else {
      const mention = `@${c.data.path}`
      out.text += mention
      if (c.data.path.startsWith(CONVERSATION)) {
        const id = c.data.path.slice(CONVERSATION.length)
        out.message += `《${nameOf(id)}》`
        if (!out.conversations.includes(id)) out.conversations.push(id)
      } else if (c.data.path.startsWith(MODEL)) {
        out.message += `@${modelNameOf(c.data.path)}`
      } else {
        out.message += mention
      }
    }
  }
  plain(doc.slice(at))
  return out
}

/** A piece of a sent message: text, or an attachment's `[name]`. */
export type Segment = { text: string } | { chip: string }

/** How Claude Code's own terminal names a pasted picture (`[Image #1]`). */
const terminalImage = (name: string): boolean => /^Image #\d{1,4}$/.test(name)

export const isImageName = (name: string): boolean =>
  terminalImage(name) || /\.(png|jpe?g|gif|webp|heic|heif|bmp|tiff|avif)$/i.test(name)

/** A sent message's text and the attachments named in it (`[image.png]`), in order. */
export function segments(text: string): Segment[] {
  const out: Segment[] = []
  let plainStart = 0
  let pos = 0
  while (pos < text.length) {
    const open = text.indexOf('[', pos)
    if (open < 0) break
    const close = text.indexOf(']', open + 1)
    if (close < 0) break
    const name = text.slice(open + 1, close)
    const dot = name.lastIndexOf('.')
    const ext = dot >= 0 ? name.slice(dot + 1) : ''
    const ok =
      terminalImage(name) ||
      (name.length > 0 &&
        name.length <= 160 &&
        !/[[\n]/.test(name) &&
        name.trim() === name &&
        ext.length >= 1 &&
        ext.length <= 8 &&
        /^[A-Za-z0-9]+$/.test(ext))
    if (ok) {
      if (open > plainStart) out.push({ text: text.slice(plainStart, open) })
      out.push({ chip: name })
      plainStart = close + 1
      pos = close + 1
    } else {
      pos = open + 1
    }
  }
  if (plainStart < text.length) out.push({ text: text.slice(plainStart) })
  return out
}

// ---------------------------------------------------------------------------
// Edits

/** The chips a draft's text has by its words alone (`@conversation:<id>` and `@model:<provider[:model]>`). */
export function inlineMentionChips(doc: string): StateEffect<{ from: number; to: number; data: ChipData }[]>[] {
  const chips = [...doc.matchAll(/@((?:conversation:[\w-]+)|(?:model:[^\s￼]+))/g)].map((m) => ({
    from: m.index,
    to: m.index + m[0].length,
    data: { kind: 'mention' as const, path: m[1], dir: false },
  }))
  return chips.length ? [addChips.of(chips)] : []
}

/** A state of `text` for composer `key`, the caret at its end. */
export function createState(key: string, text: string, extensions: Extension): EditorState {
  const state = EditorState.create({
    doc: text,
    selection: EditorSelection.cursor(text.length),
    extensions: [composerKey.of(key), chipField, extensions],
  })
  const effects = inlineMentionChips(text)
  return effects.length ? state.update({ effects }).state : state
}

/** Replaces the whole text with plain `text`, the caret at its end. */
export const setTextSpec = (state: EditorState, text: string) => ({
  changes: { from: 0, to: state.doc.length, insert: text },
  selection: EditorSelection.cursor(text.length),
})

/** Attachment chips at the selection, the caret after them. */
export function insertChipsSpec(state: EditorState, chips: Extract<ChipData, { kind: 'attachment' }>[], at?: number) {
  const sel = state.selection.main
  const from = at ?? sel.from
  const to = at ?? sel.to
  const insert = OBJECT.repeat(chips.length)
  return {
    changes: { from, to, insert },
    effects: addChips.of(chips.map((data, i) => ({ from: from + i, to: from + i + 1, data }))),
    selection: EditorSelection.cursor(from + chips.length),
    scrollIntoView: true,
  }
}

/** `from..to` (an `@query`) replaced by a mention chip and a space, the caret after them. */
export function insertMentionSpec(from: number, to: number, path: string, dir: boolean) {
  const text = `@${path}`
  return {
    changes: { from, to, insert: `${text} ` },
    effects: addChips.of([{ from, to: from + text.length, data: { kind: 'mention' as const, path, dir } }]),
    selection: EditorSelection.cursor(from + text.length + 1),
    scrollIntoView: true,
  }
}

/** Replaces an existing mention chip in place (keeping surrounding text/spacing untouched). */
export function replaceMentionSpec(from: number, to: number, path: string, dir = false) {
  const text = `@${path}`
  return {
    changes: { from, to, insert: text },
    effects: addChips.of([{ from, to: from + text.length, data: { kind: 'mention' as const, path, dir } }]),
    selection: EditorSelection.cursor(from + text.length),
    scrollIntoView: true,
  }
}

/** A piece of a message put back in a composer: text, or a chip. */
export type Part = { text: string } | { chip: Extract<ChipData, { kind: 'attachment' }> }

/**
 * `parts` (a queued message's words and its chips where they stood) ahead
 * of what the composer holds, which stays after them on a line of its own;
 * in its place when the composer is empty. The caret at the end.
 */
export function prependPartsSpec(state: EditorState, parts: Part[]) {
  let insert = ''
  const chips: { from: number; to: number; data: ChipData }[] = []
  for (const p of parts) {
    if ('text' in p) insert += p.text
    else {
      chips.push({ from: insert.length, to: insert.length + 1, data: p.chip })
      insert += OBJECT
    }
  }
  const empty = isEmpty(outgoing(state))
  if (!empty) insert += '\n'
  const to = empty ? state.doc.length : 0
  const end = empty ? insert.length : state.doc.length + insert.length
  return {
    changes: { from: 0, to, insert },
    effects: addChips.of(chips),
    selection: EditorSelection.cursor(end),
    scrollIntoView: true,
  }
}

/**
 * `quote` (lines marked `> `) at the top of the text, an empty line under
 * it, the caret at the end: a message attached as context before what is
 * being written.
 */
export function prependQuoteSpec(state: EditorState, quote: string) {
  const empty = isEmpty(outgoing(state))
  const insert = `${quote}\n`
  return {
    changes: { from: 0, to: empty ? state.doc.length : 0, insert },
    selection: EditorSelection.cursor(empty ? insert.length : state.doc.length + insert.length),
    scrollIntoView: true,
  }
}

/** The attachment chips whose ids `remove` names, deleted. */
export function removeChipsSpec(state: EditorState, remove: (id: string) => boolean) {
  const changes = chipsOf(state)
    .filter((c) => c.data.kind === 'attachment' && remove(c.data.id))
    .map((c) => ({ from: c.from, to: c.to }))
  return changes.length ? { changes } : null
}

/** The text before the caret, chips as U+FFFC; null for a selection. */
export function beforeCaret(state: EditorState): { before: string; head: number } | null {
  const sel = state.selection.main
  if (!sel.empty) return null
  let before = state.doc.sliceString(0, sel.head)
  // A mention reads as one object, as a leaf node.
  for (const c of chipsOf(state).reverse()) {
    if (c.to > sel.head || c.data.kind !== 'mention') continue
    before = before.slice(0, c.from) + OBJECT + before.slice(c.to)
  }
  return { before, head: sel.head }
}

/** `start`: the slash begins the message (a command runs only there; further in, only a skill is offered). */
export type Trigger = { kind: 'slash'; query: string; start?: boolean } | { kind: 'mention'; query: string }

/**
 * What the text before the caret asks for: the `/command` the caret ends
 * (at the start, after a space, or straight after Chinese text; no gap and
 * no other slash in it yet, so a path does not count), or the `@query` it ends.
 */
export function triggerOf(before: string): Trigger | null {
  const gap = /[\s\uFFFC]/
  const last = before.split(gap).pop() ?? ''
  if (last.startsWith('@')) return { kind: 'mention', query: last.slice(1) }
  const at = last.lastIndexOf('/')
  if (at < 0) return null
  if (at > 0 && !/[\p{Script=Han}\u3000-\u303F\uFF00-\uFFEF]/u.test(last[at - 1])) return null
  const query = last.slice(at + 1)
  return before.length === last.length && at === 0 ? { kind: 'slash', query, start: true } : { kind: 'slash', query }
}

/** The command `insert` (`/name `) in place of the trigger the caret ends, `head` being the caret. */
export function slashSpec(head: number, query: string, insert: string) {
  const from = head - query.length - 1
  return {
    changes: { from, to: head, insert },
    selection: EditorSelection.cursor(from + insert.length),
    scrollIntoView: true,
  }
}

/** A name short enough for a chip: a long one keeps its start and its end (the extension). */
export function chipName(name: string): string {
  const chars = Array.from(name)
  if (chars.length <= 14 + 9 + 1) return name
  return `${chars.slice(0, 14).join('')}…${chars.slice(-9).join('')}`
}

/** Where text position `pos` (of `outgoing().text`) is in the document: before the attachment chips there, or after them. */
function docPos(state: EditorState, pos: number, after: boolean): number {
  const doc = state.doc.toString()
  let text = 0
  for (let i = 0; i <= doc.length; i++) {
    if (text === pos) {
      if (!after) return i
      let j = i
      while (doc[j] === OBJECT) j++
      return j
    }
    if (i < doc.length && doc[i] !== OBJECT) text++
  }
  return doc.length
}

/**
 * The edit that makes the document's text `next` (a draft changed from
 * elsewhere: a quote put in, the queue or a message given back), as small
 * as it can be, so the chips outside it stay where they are.
 */
export function draftChangeSpec(state: EditorState, next: string) {
  const cur = outgoing(state).text
  if (cur === next) return null
  let a = 0
  while (a < cur.length && a < next.length && cur[a] === next[a]) a++
  let b = 0
  while (b < cur.length - a && b < next.length - a && cur[cur.length - 1 - b] === next[next.length - 1 - b]) b++
  const from = docPos(state, a, a === cur.length)
  const to = Math.max(from, docPos(state, cur.length - b, false))
  const insert = next.slice(a, next.length - b)
  const doc = state.doc.toString()
  return {
    changes: { from, to, insert },
    effects: inlineMentionChips(doc.slice(0, from) + insert + doc.slice(to)),
    selection: EditorSelection.cursor(from + insert.length),
    scrollIntoView: true,
  }
}
